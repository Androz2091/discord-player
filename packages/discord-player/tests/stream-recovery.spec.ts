import { Readable } from 'node:stream';
import { SourcePluginRuntime } from '@discord-player/plugin-host';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseExtractor, DiscordPlayer, Track, definePlugin } from '../src/index.js';

const runtimes: Array<DiscordPlayer | SourcePluginRuntime> = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.destroy()));
});

describe.each(['embedded', 'standalone'] as const)('%s stream recovery', (mode) => {
  async function fixture() {
    const runtime = mode === 'embedded' ? new DiscordPlayer({ nodes: [], send() {} }) : new SourcePluginRuntime();
    const failure = new Error('original stream failed');

    runtimes.push(runtime);

    class Original extends BaseExtractor {
      static override identifier = 'fixture.original';

      override async stream(): Promise<never> {
        throw failure;
      }
    }

    await runtime.extractors.register(Original);

    const track = new Track({ sourceReference: { pluginId: Original.identifier, data: null } });

    return { runtime, track, failure };
  }

  it('falls through failed bridges and retains the successful provider ownership and cleanup', async () => {
    const { runtime, track } = await fixture();
    const stream = Readable.from(['encoded']);
    const attempts: string[] = [];
    const transformed = vi.fn((input: { track: Track; stream: Readable }) => input);
    const resolved = vi.fn();
    const unrelatedTransform = vi.fn();
    const debug = vi.fn();
    runtime.on('debug', debug);

    for (const [id, priority] of [
      ['broken', 20],
      ['blocked', 10],
      ['winner', 0],
    ] as const) {
      await runtime.plugins.register(
        definePlugin({
          id,

          setup(ctx) {
            ctx.on(
              'track.bridge',
              () => {
                attempts.push(id);
                if (id === 'broken') throw new Error('bridge failed');
                return stream;
              },
              { priority },
            );
            ctx.on('stream.transform', transformed);
            ctx.on('track.stream.resolved', resolved);
          },
        })(),
      );
    }

    await runtime.plugins.register(
      definePlugin({
        id: 'unrelated',

        setup(ctx) {
          ctx.on('stream.transform', unrelatedTransform);
        },
      })(),
    );

    expect(await runtime.plugins.resolveStream(track, { blocked: ['blocked'] })).toEqual({ stream });
    expect(attempts).toEqual(['broken', 'winner']);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('fixture.original failed during track.stream'));
    expect(transformed).toHaveBeenCalledOnce();
    expect(resolved).toHaveBeenCalledOnce();
    expect(unrelatedTransform).not.toHaveBeenCalled();
    expect(track.sourceReference?.pluginId).toBe('fixture.original');

    await runtime.plugins.unregister('winner');

    expect(stream.destroyed).toBe(true);
  });

  it('keeps the original failure when bridging declines and both causes when bridging fails', async () => {
    const { runtime, track, failure } = await fixture();

    await expect(runtime.plugins.resolveStream(track)).rejects.toMatchObject({
      pluginId: 'fixture.original',
      operation: 'track.stream',
      cause: failure,
    });

    const bridgeFailure = new Error('bridge unavailable');
    await runtime.plugins.register(
      definePlugin({
        id: 'broken',

        setup(ctx) {
          ctx.on('track.bridge', () => {
            throw bridgeFailure;
          });
        },
      })(),
    );

    await expect(runtime.plugins.resolveStream(track)).rejects.toMatchObject({
      cause: { pluginId: 'broken', cause: bridgeFailure },
      errors: [
        { pluginId: 'fixture.original', operation: 'track.stream', cause: failure },
        { pluginId: 'broken', operation: 'track.bridge', cause: bridgeFailure },
      ],
    });
  });

  it('never bridges direct operation calls, cancellation or missing remote hosts', async () => {
    const { runtime, track } = await fixture();
    const bridge = vi.fn(() => ({ url: 'https://example.test/fallback' }));
    await runtime.plugins.register(
      definePlugin({
        id: 'bridge',

        setup(ctx) {
          ctx.on('track.bridge', bridge);
        },
      })(),
    );

    await expect(
      runtime.plugins.execute('track.stream', { track }, { pluginId: 'fixture.original' }),
    ).rejects.toMatchObject({
      pluginId: 'fixture.original',
      operation: 'track.stream',
    });

    track.sourceReference = { pluginId: 'fixture.original', hostId: 'other-host', data: null };
    await expect(runtime.plugins.resolveStream(track)).rejects.toThrow('owning source host');

    const controller = new AbortController();
    const reason = new Error('stream cancelled');
    await runtime.plugins.register(
      definePlugin({
        id: 'cancelled',

        setup(ctx) {
          ctx.on('track.stream', () => {
            controller.abort(reason);
            throw new Error('interrupted');
          });
        },
      })(),
    );

    const cancelled = new Track({ sourceReference: { pluginId: 'cancelled', data: null } });
    await expect(runtime.plugins.resolveStream(cancelled, { signal: controller.signal })).rejects.toBe(reason);
    expect(bridge).not.toHaveBeenCalled();
  });

  it.each(['remote', 'transform'] as const)(
    'disposes bridged bytes after a %s failure without retrying',
    async (failure) => {
      const { runtime, track } = await fixture();
      const stream = Readable.from(['encoded']);
      const bridge = vi.fn(() => stream);
      const later = vi.fn((input: { track: Track; stream: Readable }) => input);
      await runtime.plugins.register(
        definePlugin({
          id: 'bridge',

          setup(ctx) {
            ctx.on('track.bridge', bridge);
            ctx.on(
              'stream.transform',
              () => {
                throw new Error('transform failed');
              },
              { priority: 10 },
            );
            ctx.on('stream.transform', later);
          },
        })(),
      );

      await expect(runtime.plugins.resolveStream(track, { remote: failure === 'remote' })).rejects.toMatchObject({
        pluginId: 'bridge',
        operation: failure === 'remote' ? 'track.stream' : 'stream.transform',
      });
      expect(stream.destroyed).toBe(true);
      expect(bridge).toHaveBeenCalledOnce();
      expect(later).not.toHaveBeenCalled();
    },
  );
});

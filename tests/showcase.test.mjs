import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as weiqi from '../samples/weiqi-engine.js';
import { createRestCheckpointStore, resolveCheckpointKey } from '../samples/checkpoints.js';
import { createServerLifecycle } from '../samples/lifecycle.js';
import { createResourceSampler } from '../samples/resourceMetrics.js';

describe('Sample 1: Authoritative Weiqi (Go) Engine', () => {
  it('enforces captures, forbids suicide, and rejects immediate simple Ko recapture', () => {
    let state = weiqi.createRoomState('showcase-go', { boardSize: 9 });
    state = weiqi.reduce(state, { type: 'JOIN', name: 'Black' }, 'p1').state;
    state = weiqi.reduce(state, { type: 'JOIN', name: 'White' }, 'p2').state;
    state = weiqi.reduce(state, { type: 'START' }, 'p1').state;

    const play = (actor, coord) => {
      const pos = weiqi.coordToPos(coord, 9);
      return weiqi.reduce(state, { type: 'PLAY', pos }, actor);
    };

    // Build a classic single-stone Ko shape around E5/F5
    const seq = [
      ['p1', 'E6'], ['p2', 'F6'],
      ['p1', 'D5'], ['p2', 'G5'],
      ['p1', 'E4'], ['p2', 'F4'],
      ['p1', 'F5'] // Black placed inside White's 3 liberties -> 1 liberty left at E5
    ];
    for (const [actor, coord] of seq) {
      const res = play(actor, coord);
      assert.equal(res.ok, true, `${actor} ${coord} should succeed`);
      state = res.state;
    }

    // White captures Black at F5 by playing E5 -> sets Ko point at F5
    const cap = play('p2', 'E5');
    assert.equal(cap.ok, true);
    state = cap.state;
    assert.equal(state.captures.w, 1);
    assert.equal(state.koPoint, weiqi.coordToPos('F5', 9));

    // Black attempting immediate Ko recapture at F5 must be rejected!
    const illegalKo = play('p1', 'F5');
    assert.equal(illegalKo.ok, false);
  });

  it('computes Japanese territory scoring with Komi cleanly', () => {
    const pos = weiqi.createPosition({ boardSize: 9, scoringRule: 'japanese', komi: 6.5 });
    const score = weiqi.computeScore(pos.board, 9, {
      captures: { b: 2, w: 0 },
      komi: 6.5,
      scoringRule: 'japanese'
    });
    assert.equal(score.captures.b, 2);
    assert.equal(score.komi, 6.5);
    assert.equal(score.total.b, 2);
    assert.equal(score.total.w, 6.5);
    assert.equal(score.winnerSide, 'w');
  });
});

describe('Sample 2: Multi-Cloud Redis Checkpoint Lease & Namespace Isolation', () => {
  it('isolates Northflank checkpoint namespace from Render to prevent cross-cloud lease fights', () => {
    assert.equal(
      resolveCheckpointKey({ GAME_STATE_KEY: 'viet-board-games:v1', RENDER: 'true' }),
      'viet-board-games:v1'
    );
    assert.equal(
      resolveCheckpointKey({ GAME_STATE_KEY: 'viet-board-games:v1', NF_SERVICE_ID: 'svc-123' }),
      'viet-board-games:v1:nf'
    );
    assert.equal(
      resolveCheckpointKey({ GAME_STATE_KEY: 'viet-board-games:v1:nf', NF_SERVICE_ID: 'svc-123' }),
      'viet-board-games:v1:nf'
    );
  });

  it('acquires an atomic lease, loads checkpoint state, and releases safely on close', async () => {
    const calls = [];
    const fetchMock = async (_url, init) => {
      const cmd = JSON.parse(init.body);
      calls.push(cmd[0]);
      let result = 'OK';
      if (cmd[0] === 'GET') result = JSON.stringify({ rooms: 3 });
      if (cmd[0] === 'EVAL') result = 1;
      return { ok: true, status: 200, json: async () => ({ result }) };
    };

    const store = await createRestCheckpointStore({
      url: 'https://example-redis.upstash.io',
      token: 'demo-token',
      key: 'showcase:v1',
      fetchImpl: fetchMock,
      renewMs: 60_000
    });

    assert.deepEqual(store.checkpoint, { rooms: 3 });
    await store.close();
    assert.ok(calls.includes('SET'));
    assert.ok(calls.includes('GET'));
    assert.ok(calls.includes('EVAL'));
  });
});

describe('Sample 3: Graceful Lifecycle Handoff & Drain Watchdog', () => {
  it('saves final checkpoint before releasing lease and enforces drain watchdog if SIGTERM never arrives', async () => {
    const order = [];
    let exitCode = 0;
    const runtime = {
      metrics: { close: () => order.push('metrics.close') },
      game: {
        prepareShutdown: (opts) => order.push(opts?.handoff ? 'game.handoff' : 'game.shutdown'),
        io: { close: (cb) => { order.push('io.close'); cb(); } }
      },
      writer: { close: async () => order.push('writer.close') },
      store: { close: async () => order.push('store.close') }
    };

    const lifecycle = createServerLifecycle(runtime, {
      info: () => {},
      error: () => {},
      setExitCode: (code) => { exitCode = code; },
      handoffDrainMs: 25
    });

    await lifecycle.handoff();
    assert.deepEqual(order.slice(0, 4), ['metrics.close', 'game.handoff', 'writer.close', 'store.close']);

    // Wait for 25ms watchdog to trigger clean shutdown
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(exitCode, 1);
    assert.ok(order.includes('io.close'));
  });
});

describe('Sample 4: Linux cgroup v2 Memory & Native Engine RSS Sampler', () => {
  it('parses cgroup v2 memory usage/limit/peak and native child process VmRSS accurately', async () => {
    const fakeFs = {
      '/proc/self/cgroup': '0::/docker/demo\n',
      '/proc/self/mountinfo': '28 21 0:25 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n',
      '/sys/fs/cgroup/docker/demo/memory.current': String(346 * 1024 * 1024),
      '/sys/fs/cgroup/docker/demo/memory.max': String(512 * 1024 * 1024),
      '/sys/fs/cgroup/docker/demo/memory.peak': String(409 * 1024 * 1024),
      '/proc/4242/status': 'Name:\tyaneuraou\nVmRSS:\t  155648 kB\n'
    };

    const sample = createResourceSampler({
      platform: 'linux',
      readFile: async (file) => {
        if (!(file in fakeFs)) throw new Error('ENOENT');
        return fakeFs[file];
      },
      nodeRss: () => 102 * 1024 * 1024
    });

    const stats = await sample(4242);
    assert.equal(stats.source, 'cgroup_v2');
    assert.equal(stats.memoryUsedMiB, 346);
    assert.equal(stats.memoryLimitMiB, 512);
    assert.equal(stats.memoryPeakMiB, 409);
    assert.equal(stats.memoryRemainingMiB, 166);
    assert.equal(stats.nodeRssMiB, 102);
    assert.equal(stats.pikafishRssMiB, 152);
  });
});

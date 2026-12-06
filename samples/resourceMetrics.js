import { readFile as readText } from 'node:fs/promises';
import path from 'node:path';

const MIB = 1024 ** 2;
const mib = (bytes) => bytes === null ? null : Math.ceil(bytes / MIB);
const bytesOf = (text) => typeof text === 'string' && /^\d+$/.test(text.trim()) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
const unescapeMount = (text) => text.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

// Resolve this process's group, including non-root cgroups and bind mounts.
// Never use host free RAM or assume a 512 MiB limit if the kernel hides it.
function memoryGroup(groups, mounts) {
  const memberships = groups.split('\n').flatMap((line) => {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line);
    return match ? [{ controllers: match[1].split(','), dir: match[2] }] : [];
  });
  for (const version of [2, 1]) {
    const self = memberships.find((g) => version === 2 ? g.controllers[0] === '' : g.controllers.includes('memory'));
    if (!self || self.dir.split('/').includes('..')) continue;
    for (const line of mounts.split('\n')) {
      const [before, after] = line.split(' - '), fields = before?.split(' '), fs = after?.split(' ');
      if (!fs || fs[0] !== (version === 2 ? 'cgroup2' : 'cgroup') || (version === 1 && !fs[2]?.split(',').includes('memory'))) continue;
      const root = unescapeMount(fields[3] || ''), mount = unescapeMount(fields[4] || '');
      if (!mount.startsWith('/sys/fs/cgroup') || !root.startsWith('/')) continue;
      // A cgroup namespace reports '/' for its own root even when the mount
      // retains the underlying host path in mountinfo.
      const relative = self.dir === '/' ? '' : path.posix.relative(root, self.dir);
      if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) continue;
      return { version, dir: path.posix.join(mount, relative) };
    }
  }
  return null;
}

export function createResourceSampler({ readFile = readText, platform = process.platform, nodeRss = () => process.memoryUsage.rss() } = {}) {
  const read = async (file) => { try { return await readFile(file, 'utf8'); } catch { return null; } };
  let group;
  return async (nativePid) => {
    if (!group) group = platform === 'linux'
      ? Promise.all([read('/proc/self/cgroup'), read('/proc/self/mountinfo')]).then(([groups, mounts]) => groups && mounts ? memoryGroup(groups, mounts) : null)
      : Promise.resolve(null);
    const location = await group;
    let used = null, limit = null, peak = null;
    if (location) {
      const names = location.version === 2 ? ['memory.current', 'memory.max', 'memory.peak'] : ['memory.usage_in_bytes', 'memory.limit_in_bytes', 'memory.max_usage_in_bytes'];
      [used, limit, peak] = (await Promise.all(names.map((name) => read(location.dir + '/' + name)))).map(bytesOf);
    }
    const nativeStatus = platform === 'linux' && Number.isSafeInteger(nativePid) && nativePid > 0 ? await read(`/proc/${nativePid}/status`) : null;
    const nativeKiB = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(nativeStatus || '')?.[1];
    return {
      source: used === null ? 'process_only' : 'cgroup_v' + location.version,
      memoryUsedMiB: mib(used), memoryLimitMiB: mib(limit),
      memoryRemainingMiB: used !== null && limit !== null ? Math.max(0, Math.floor((limit - used) / MIB)) : null,
      memoryPeakMiB: mib(peak),
      memoryUsedPercent: used !== null && limit > 0 ? Math.round(used / limit * 1000) / 10 : null,
      nodeRssMiB: mib(nodeRss()), pikafishRssMiB: nativeKiB ? mib(Number(nativeKiB) * 1024) : null
    };
  };
}

// No requests, no process spawning, no public endpoint. A single unref'd timer
// samples once a minute only while clients or bot work are present.
export function createResourceLogger({ getState, sample = createResourceSampler(), info = console.info, intervalMs = 60_000, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let closed = false, periodic, deferred, inFlight, pending = false, lastSample = -Infinity, engineKey;
  const eventGap = Math.min(5000, intervalMs);
  const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const state = () => {
    const s = getState?.() || {};
    return { rooms: count(s.rooms), connections: count(s.connections), botQueue: count(s.botQueue), botBusy: Boolean(s.botBusy), workerLoaded: Boolean(s.workerLoaded), stockfishLoaded: Boolean(s.stockfishLoaded), pikafishPlayers: count(s.pikafishPlayers), pikafishWaitingPlayers: count(s.pikafishWaitingPlayers), pikafishPlayerLimit: count(s.pikafishPlayerLimit), nativePid: Number.isSafeInteger(s.nativePid) && s.nativePid > 0 ? s.nativePid : null };
  };
  const keyOf = (s) => `${s.workerLoaded}:${s.stockfishLoaded}:${s.nativePid}`;
  const active = (s) => s.connections > 0 || s.botBusy || s.botQueue > 0;
  const arm = () => {
    if (closed || periodic || !active(state())) return;
    periodic = setTimer(() => { periodic = null; if (!closed && active(state())) { void report('periodic'); arm(); } }, intervalMs);
    periodic?.unref?.();
  };
  function later() {
    if (closed || deferred) return;
    deferred = setTimer(() => { deferred = null; if (!closed) void report('engine_state_changed'); }, Math.max(1, eventGap - (now() - lastSample)));
    deferred?.unref?.();
  }
  function report(reason = 'startup') {
    if (closed) return Promise.resolve(null);
    if (inFlight) { pending = true; return inFlight; }
    lastSample = now();
    const s = state();
    engineKey = keyOf(s);
    inFlight = (async () => {
      try {
        const memory = await sample(s.nativePid);
        if (closed) return null;
        // Whitelist fields: no player IDs, room names, tokens, positions or env.
        const { nativePid, ...counts } = s;
        const record = { reason, ...memory, ...counts, pikafishRunning: nativePid !== null };
        info('[resources] ' + JSON.stringify(record));
        return record;
      } catch { return null; } // Monitoring must never interrupt gameplay.
    })().finally(() => { inFlight = null; if (pending && !closed) { pending = false; later(); } });
    return inFlight;
  }
  function activity() {
    if (closed) return;
    const s = state(), key = keyOf(s);
    if (engineKey !== undefined && key !== engineKey) {
      engineKey = key;
      if (now() - lastSample >= eventGap && !inFlight) void report('engine_state_changed'); else later();
    } else if (active(s) && now() - lastSample >= intervalMs) void report('activity');
    if (active(s)) arm(); else { clearTimer(periodic); periodic = null; }
  }
  function close() { closed = true; clearTimer(periodic); clearTimer(deferred); periodic = deferred = null; }
  return { report, activity, close };
}

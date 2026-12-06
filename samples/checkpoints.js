import { randomUUID } from 'node:crypto';

export function resolveCheckpointKey(env = process.env) {
  const configured = typeof env?.GAME_STATE_KEY === 'string' ? env.GAME_STATE_KEY.trim() : '';
  const base = configured || 'viet-board-games:v1';
  const isNorthflank = Boolean(env?.NF_DEPLOYMENT_SHA || env?.NF_SERVICE_ID || env?.NF_PROJECT_ID);
  if (isNorthflank && env?.RENDER !== 'true' && !/(:nf\b|northflank)/i.test(base)) {
    return `${base.slice(0, 125)}:nf`;
  }
  return base;
}

// Optional REST storage: no database driver, per-move reads, or local disk dependency.
// A lease prevents two processes from overwriting one another's rooms.
export async function createRestCheckpointStore({
  url, token, key = 'viet-board-games:v1', fetchImpl = fetch,
  leaseMs = 45_000, renewMs = 15_000, acquireTimeoutMs = 55_000,
  onLeaseLost = () => {}, onHandoff = onLeaseLost
}) {
  const endpoint = new URL(typeof url === 'string' ? url.trim() : url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Checkpoint URL must be HTTPS');
  if (!token) throw new Error('Checkpoint token is required');
  if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(key)) throw new Error('Invalid checkpoint namespace');
  const base = endpoint.href.replace(/\/+$/, '');
  const owner = randomUUID();
  // Legacy processes exit as soon as they hand off, so Render can restart them
  // while draining the old deployment. Their unversioned requests must not
  // retire the replacement again. New requests still retire legacy holders.
  const handoffRequest = 'v2:' + owner;
  const prefix = '{' + key + '}';
  const dataKey = prefix + ':checkpoint';
  const lockKey = prefix + ':lease';
  const handoffKey = prefix + ':handoff';
  let validUntil = 0;
  let closed = false;
  let renewal;
  const command = async (args) => {
    const response = await fetchImpl(base, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify(args), signal: AbortSignal.timeout(4_000)
    });
    if (!response.ok) throw new Error('Checkpoint service returned HTTP ' + response.status +
      ([401, 403].includes(response.status) ? '. Verify matching Upstash REST URL and Standard (read/write) REST token, database status and access restrictions.' : ''));
    const body = await response.json();
    if (body.error) throw new Error('Checkpoint command failed');
    return body.result;
  };
  const acquireDeadline = Date.now() + acquireTimeoutMs;
  let acquiredAt;
  let requestedHandoff = false;
  while (true) {
    acquiredAt = Date.now();
    if (await command(['SET', lockKey, owner, 'NX', 'PX', leaseMs]) === 'OK') break;
    if (Date.now() >= acquireDeadline) throw new Error('Another game server holds the checkpoint lease. Please retry after it shuts down.');
    if (!requestedHandoff) {
      await command(['SET', handoffKey, handoffRequest, 'PX', acquireTimeoutMs + leaseMs]);
      requestedHandoff = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  validUntil = acquiredAt + leaseMs - 2_000;
  const release = () => command(['EVAL', "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end", 1, lockKey, owner]);
  const loseLease = (error) => {
    validUntil = 0;
    clearInterval(renewal);
    onLeaseLost(error);
  };
  let checkpoint;
  try {
    const raw = await command(['GET', dataKey]);
    checkpoint = raw == null ? null : JSON.parse(raw);
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
  let renewing = false;
  renewal = setInterval(async () => {
    if (closed || renewing) return;
    renewing = true;
    const startedAt = Date.now();
    try {
      const result = await command(['EVAL', "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end; local handoff=redis.call('GET',KEYS[2]); if handoff and string.sub(handoff,1,3) == 'v2:' and handoff ~= 'v2:' .. ARGV[1] then return -1 end; return redis.call('PEXPIRE',KEYS[1],ARGV[2])", 2, lockKey, handoffKey, owner, leaseMs]);
      if (result === -1) {
        clearInterval(renewal);
        await onHandoff(new Error('Handing rooms to a newer server instance'));
        return;
      }
      if (result !== 1) throw new Error('Checkpoint lease lost');
      if (!closed) validUntil = startedAt + leaseMs - 2_000;
    } catch (error) { if (!closed) loseLease(error); }
    finally { renewing = false; }
  }, renewMs);
  renewal.unref?.();
  return {
    checkpoint,
    isWritable: () => !closed && Date.now() < validUntil,
    async save(value) {
      if (closed || Date.now() >= validUntil) throw new Error('Checkpoint lease is unavailable');
      const result = await command(['EVAL', "if redis.call('GET',KEYS[1]) == ARGV[1] then redis.call('SET',KEYS[2],ARGV[2],'EX',86400); return 1 else return 0 end", 2, lockKey, dataKey, owner, JSON.stringify(value)]);
      if (result !== 1) {
        const error = new Error('Checkpoint lease lost');
        loseLease(error);
        throw error;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      validUntil = 0;
      clearInterval(renewal);
      await release();
    }
  };
}

// At most one write in flight. A busy game produces at most one checkpoint per interval.
// Graceful shutdown flushes immediately; abrupt crashes can lose up to intervalMs of moves.
export function createCheckpointWriter(store, { intervalMs = 5_000, onError = console.error } = {}) {
  let latest;
  let timer;
  let pending;
  let closed = false;
  function schedule() {
    if (!closed && !timer && !pending && latest) {
      timer = setTimeout(() => { timer = null; flush().catch(onError); }, intervalMs);
      timer.unref?.();
    }
  }
  async function flush() {
    clearTimeout(timer);
    timer = null;
    if (pending) await pending;
    if (!latest) return;
    const source = latest;
    latest = null;
    const value = structuredClone(source());
    pending = store.save(value);
    try { await pending; }
    catch (error) { if (!latest) latest = source; throw error; }
    finally { pending = null; schedule(); }
  }
  return {
    markChanged(source) { if (!closed) { latest = source; schedule(); } },
    flush,
    async close() {
      closed = true;
      clearTimeout(timer);
      await flush();
    }
  };
}

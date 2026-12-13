const { createHash } = require('node:crypto');
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');

// Only Vercel's overwritten header is trusted on Vercel. Local servers use the socket.
function clientAddress(req) {
  const address = process.env.VERCEL ? req.get('x-vercel-forwarded-for') : req.socket.remoteAddress;
  const raw = typeof address === 'string' ? address.trim() : '';
  if (!isIP(raw)) return 'unknown'; // Missing/invalid headers share one bucket, never bypass it.
  if (raw.startsWith('::ffff:') && isIP(raw.slice(7)) === 4) return raw.slice(7);
  if (isIP(raw) === 6) {
    // Canonicalize IPv6 and group temporary addresses within the same /64 network.
    const expanded = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
    const [left, right = ''] = expanded.split('::');
    const a = left ? left.split(':') : [], b = right ? right.split(':') : [];
    const parts = expanded.includes('::') ? [...a, ...Array(8-a.length-b.length).fill('0'), ...b] : a;
    return parts.slice(0, 4).map(part => parseInt(part, 16).toString(16)).join(':') + '::/64';
  }
  return raw;
}
const keyFor = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// Increment and set the expiry in one atomic operation across instances.
const consumeScript = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('PTTL', KEYS[1])
local limit = tonumber(ARGV[1])
if ttl < 0 then
  count = 1
  ttl = tonumber(ARGV[2]) * 1000
  redis.call('SET', KEYS[1], count, 'PX', ttl)
elseif count <= limit then
  count = redis.call('INCR', KEYS[1])
end
return {count, ttl}
`;

function createRedisStore(env = process.env, request = fetch) {
  const useUpstashNames = env.UPSTASH_REDIS_REST_URL || env.UPSTASH_REDIS_REST_TOKEN;
  const url = useUpstashNames ? env.UPSTASH_REDIS_REST_URL : env.KV_REST_API_URL;
  const token = useUpstashNames ? env.UPSTASH_REDIS_REST_TOKEN : env.KV_REST_API_TOKEN;
  const prefix = 'webbit:rate-limit:' + (env.VERCEL_ENV || env.NODE_ENV || 'development') + ':';
  async function command(args, validResult) {
    try {
      if (!url || !token || new URL(url).protocol !== 'https:') throw new Error();
      const response = await request(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        redirect: 'error',
        signal: AbortSignal.timeout(2000)
      });
      if (!response.ok) throw new Error();
      const { result, error } = await response.json();
      if (error || !validResult(result)) throw new Error();
      return result;
    } catch {
      throw Object.assign(new Error('Rate limit store unavailable'), { status: 503 });
    }
  }
  return {
    consume: (key, limit, seconds) => command(
      ['EVAL', consumeScript, 1, prefix + key, limit, seconds],
      result => Array.isArray(result) && result.length === 2 && result.every(Number.isSafeInteger)
    ),
    clear: key => command(['DEL', prefix + key], Number.isSafeInteger),
    save: (key, value, seconds) => command(
      ['SET', prefix + key, JSON.stringify(value), 'EX', seconds], result => result === 'OK'
    ),
    take: async key => {
      const value = await command(['GETDEL', prefix + key], result => result === null || typeof result === 'string');
      return value === null ? null : JSON.parse(value);
    }
  };
}

function createLocalStore(now = Date.now) {
  const buckets = new Map();
  const challenges = new Map();
  return {
    async consume(key, limit, seconds) {
      const time = now();
      for (const [id, bucket] of buckets) if (bucket.expires <= time) buckets.delete(id);
      const bucket = buckets.get(key) || { count: 0, expires: time + seconds * 1000 };
      if (bucket.count <= limit) bucket.count++;
      buckets.set(key, bucket);
      return [bucket.count, bucket.expires - time];
    },
    async clear(key) { buckets.delete(key); },
    async save(key, value, seconds) {
      const time = now();
      for (const [id, entry] of challenges) if (entry.expires <= time) challenges.delete(id);
      challenges.set(key, { value, expires: time + seconds * 1000 });
    },
    async take(key) {
      const entry = challenges.get(key);
      challenges.delete(key);
      return entry && entry.expires > now() ? entry.value : null;
    }
  };
}

function createRateLimiter(store) {
  async function consume(key, limit, seconds) {
    const [count, ttl] = await store.consume(key, limit, seconds);
    return { allowed: count <= limit, retryAfter: Math.max(1, Math.ceil(ttl / 1000)) };
  }
  async function enforce(req, res, scope, identity, limit, seconds) {
    const result = await consume(keyFor(scope, identity), limit, seconds);
    if (result.allowed) return true;
    res.set('Retry-After', String(result.retryAfter));
    res.status(429).render('error', { title: '少し時間をおいてください', message: `操作が続いています。約${Math.ceil(result.retryAfter/60)}分後にもう一度お試しください。この操作は実行されていません。` });
    return false;
  }
  // Account-wide failures slow down invalid attempts but never lock out a correct password.
  async function failedLogin(loginId) {
    const result = await consume(keyFor('account-failure', loginId), 10, 900);
    if (!result.allowed) await delay(1000);
    return result;
  }
  const clear = (...parts) => store.clear(keyFor(...parts));
  return {
    enforce, failedLogin, clear,
    passwordAttempt: loginId => consume(keyFor('passkey-password-attempt', loginId), 10, 900),
    saveChallenge: (id, value, seconds) => store.save(keyFor('passkey-challenge', id), value, seconds),
    takeChallenge: id => store.take(keyFor('passkey-challenge', id))
  };
}
module.exports = { createRateLimiter, createRedisStore, createLocalStore, clientAddress, keyFor };

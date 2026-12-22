// What BullMQ needs to open its own Redis connections, taken from the same REDIS_URL the rest
// of the app uses. BullMQ wants connection options rather than a URL, and it opens (and closes)
// several connections of its own: one per queue and one per worker, since a worker's blocking
// wait would otherwise stall every other command on a shared connection.
export interface RedisConnectionOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: Record<string, never>;
}

export function redisConnectionFromUrl(url: string): RedisConnectionOptions {
  const parsed = new URL(url);
  const db = parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : undefined;

  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username && { username: decodeURIComponent(parsed.username) }),
    ...(parsed.password && { password: decodeURIComponent(parsed.password) }),
    ...(db !== undefined && Number.isInteger(db) && { db }),
    // rediss:// is Redis over TLS, which managed Redis services (Upstash, Render, ...) require.
    ...(parsed.protocol === 'rediss:' && { tls: {} }),
  };
}

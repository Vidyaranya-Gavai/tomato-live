import { Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';

// Where riders are, kept in Redis so a ping costs one fast in-memory step and never touches PostgreSQL.
//
//   riders:geo       GEO set   member = rider id        "who is near this point?"
//   riders:lastseen  sorted set  score  = ms timestamp  "who has gone quiet?"
//   rider:<id>       hash      last position and details of one rider
export const GEO_KEY = 'riders:geo';
export const LASTSEEN_KEY = 'riders:lastseen';
export const riderKey = (riderId: string) => `rider:${riderId}`;

// Every accepted ping is also published here, so a customer following the rider's order hears about it
// without the ping ever touching PostgreSQL or looking up which order the rider is carrying.
// Publishing to a channel nobody listens to costs Redis next to nothing.
export const RIDER_CHANNEL_PREFIX = 'track:rider:';
export const riderChannel = (riderId: string) => `${RIDER_CHANNEL_PREFIX}${riderId}`;

// A rider's hash is a convenience copy; let it expire if a rider is never heard from again.
const HASH_TTL_MS = 24 * 60 * 60 * 1000;
// Stale riders are removed in batches this big, to keep each Redis call short.
const SWEEP_BATCH = 500;

export interface Ping {
  lat: number;
  lng: number;
  // When the device measured the position (ms since epoch). Used only to put pings in order.
  recordedAtMs: number;
  heading?: number;
  speed?: number;
  accuracy?: number;
}

export interface RiderPosition {
  lat: number;
  lng: number;
  heading?: number;
  speed?: number;
  accuracy?: number;
  // When we received the last accepted ping.
  updatedAtMs: number;
  recordedAtMs: number;
}

export interface NearbyRider {
  riderId: string;
  distanceM: number;
}

// Records one ping atomically.
//
//   KEYS  geo, lastseen, the rider's hash
//   ARGV  rider id, lng, lat, now ms, recorded-at ms, heading, speed, accuracy (empty = not sent),
//         offline-after ms, hash ttl ms, pub/sub channel, the message to publish
//   returns { accepted, came online }
//
// A ping older than the one already stored is dropped (a delayed packet must not move the rider
// backwards). Whether the rider "came online" is decided here, against the same data the ping
// updates, so two pings arriving together cannot both claim it.
const RECORD_SCRIPT = `
local stored = redis.call('HGET', KEYS[3], 'recorded_at')
if stored and tonumber(stored) > tonumber(ARGV[5]) then
  return { 0, 0 }
end

local previous = redis.call('ZSCORE', KEYS[2], ARGV[1])
local was_online = previous and (tonumber(ARGV[4]) - tonumber(previous)) <= tonumber(ARGV[9])

redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[3], 'lng', ARGV[2], 'ts', ARGV[4], 'recorded_at', ARGV[5])

-- An optional field left out of THIS ping must not keep showing the previous ping's value.
local optional = { 'heading', 'speed', 'accuracy' }
for i = 1, 3 do
  local value = ARGV[5 + i]
  if value ~= '' then
    redis.call('HSET', KEYS[3], optional[i], value)
  else
    redis.call('HDEL', KEYS[3], optional[i])
  end
end
redis.call('PEXPIRE', KEYS[3], ARGV[10])

-- Tell whoever follows this rider. Inside the script, so it costs no extra round trip and only an
-- accepted ping is announced (a dropped, older one never moves a customer's map backwards).
redis.call('PUBLISH', ARGV[11], ARGV[12])

if was_online then return { 1, 0 } end
return { 1, 1 }
`;

// Removes riders not heard from since the cutoff, and returns who they were. One atomic step,
// so two sweepers running at once never both receive the same rider.
//   KEYS lastseen, geo     ARGV cutoff ms (exclusive), batch size
const SWEEP_SCRIPT = `
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #stale > 0 then
  redis.call('ZREM', KEYS[1], unpack(stale))
  redis.call('ZREM', KEYS[2], unpack(stale))
end
return stale
`;

@Injectable()
export class LocationStore {
  constructor(private readonly redis: RedisService) {}

  // Stores a ping. `accepted` is false when it was older than what we already have.
  // `cameOnline` is true when the rider was not currently considered online (new, or silent
  // for longer than `offlineAfterMs`).
  async record(
    riderId: string,
    ping: Ping,
    nowMs: number,
    offlineAfterMs: number,
  ): Promise<{ accepted: boolean; cameOnline: boolean }> {
    const [accepted, cameOnline] = (await this.redis.eval(
      RECORD_SCRIPT,
      3,
      GEO_KEY,
      LASTSEEN_KEY,
      riderKey(riderId),
      riderId,
      ping.lng,
      ping.lat,
      nowMs,
      ping.recordedAtMs,
      ping.heading ?? '',
      ping.speed ?? '',
      ping.accuracy ?? '',
      offlineAfterMs,
      HASH_TTL_MS,
      riderChannel(riderId),
      JSON.stringify({
        lat: ping.lat,
        lng: ping.lng,
        heading: ping.heading,
        speed: ping.speed,
        accuracy: ping.accuracy,
        recorded_at: ping.recordedAtMs,
        ts: nowMs,
      }),
    )) as [number, number];
    return { accepted: accepted === 1, cameOnline: cameOnline === 1 };
  }

  async get(riderId: string): Promise<RiderPosition | null> {
    const h = await this.redis.hgetall(riderKey(riderId));
    if (!h.lat || !h.lng || !h.ts) return null;
    const optional = (value: string | undefined) => (value === undefined ? undefined : Number(value));
    return {
      lat: Number(h.lat),
      lng: Number(h.lng),
      heading: optional(h.heading),
      speed: optional(h.speed),
      accuracy: optional(h.accuracy),
      updatedAtMs: Number(h.ts),
      recordedAtMs: Number(h.recorded_at),
    };
  }

  // The nearest riders to a point, closest first, who have been heard from recently.
  // A rider whose last ping is older than `offlineAfterMs` is skipped even if the sweeper
  // has not removed them yet, so dispatch never offers an order to someone who has gone quiet.
  async nearest(
    point: { lat: number; lng: number },
    radiusM: number,
    count: number,
    nowMs: number,
    offlineAfterMs: number,
  ): Promise<NearbyRider[]> {
    const found = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      point.lng,
      point.lat,
      'BYRADIUS',
      radiusM,
      'm',
      'ASC',
      'COUNT',
      count,
      'WITHDIST',
    )) as [string, string][];
    if (found.length === 0) return [];

    const fresh = await this.freshAmong(
      found.map(([riderId]) => riderId),
      nowMs - offlineAfterMs,
    );
    return found
      .filter(([riderId]) => fresh.has(riderId))
      .map(([riderId, distance]) => ({ riderId, distanceM: Number(distance) }));
  }

  // Which of these riders were heard from at or after `sinceMs`.
  async freshAmong(riderIds: string[], sinceMs: number): Promise<Set<string>> {
    if (riderIds.length === 0) return new Set();
    const scores = await this.redis.zmscore(LASTSEEN_KEY, ...riderIds);
    return new Set(riderIds.filter((_, i) => scores[i] !== null && Number(scores[i]) >= sinceMs));
  }

  // Removes up to one batch of riders last heard from before `cutoffMs`; returns them.
  async sweepStale(cutoffMs: number, batch = SWEEP_BATCH): Promise<string[]> {
    return (await this.redis.eval(SWEEP_SCRIPT, 2, LASTSEEN_KEY, GEO_KEY, cutoffMs, batch)) as string[];
  }

  // Forgets riders entirely (their last known position too).
  async remove(riderIds: string[]): Promise<void> {
    if (riderIds.length === 0) return;
    const pipeline = this.redis.pipeline();
    pipeline.zrem(LASTSEEN_KEY, ...riderIds);
    pipeline.zrem(GEO_KEY, ...riderIds);
    pipeline.del(...riderIds.map(riderKey));
    await pipeline.exec();
  }
}

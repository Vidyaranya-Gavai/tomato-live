import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { vi } from 'vitest';

// No background sweeper in this suite: every sweep here is run by the test itself.
// A one-second offline window lets the presence tests use real, short waits.
vi.hoisted(() => {
  process.env.PROCESS_ROLE = 'api';
  process.env.RIDER_OFFLINE_AFTER_SECONDS = '1';
});

import { AppConfigModule } from '../src/config/app-config.module.js';
import { haversineMeters, randomPointNear } from '../src/common/geo.js';
import { DbModule } from '../src/db/db.module.js';
import { PrismaService } from '../src/db/prisma.service.js';
import { GEO_KEY, LASTSEEN_KEY, LocationStore, riderKey } from '../src/location/location.store.js';
import { LocationModule } from '../src/location/location.module.js';
import { LocationService } from '../src/location/location.service.js';
import { PresenceService } from '../src/location/presence.service.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';

// Runs the real Lua scripts against the real Redis, and the presence logic against the real
// PostgreSQL, both from .env. Every rider it creates is removed afterwards.
describe('rider location store (e2e)', () => {
  let moduleRef: TestingModule;
  let redis: RedisService;
  let prisma: PrismaService;
  let store: LocationStore;
  let location: LocationService;
  let presence: PresenceService;

  const centre = { lat: 18.5204, lng: 73.8567 };
  const OFFLINE_AFTER = 60_000;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const created: string[] = [];

  const id = () => {
    const riderId = randomUUID();
    created.push(riderId);
    return riderId;
  };
  const ping = (lat = centre.lat, lng = centre.lng, recordedAtMs = Date.now()) => ({ lat, lng, recordedAtMs });

  // A rider as a database row too, for the presence tests.
  async function dbRider(status: 'ONLINE' | 'OFFLINE' = 'OFFLINE') {
    const riderId = id();
    await prisma.user.create({
      data: { id: riderId, role: 'RIDER', name: 'Loc Rider', email: `e2e-loc-${riderId}@example.test`, passwordHash: '!' },
    });
    await prisma.rider.create({ data: { id: riderId, status } });
    return riderId;
  }
  const dbStatus = async (riderId: string) => (await prisma.rider.findUniqueOrThrow({ where: { id: riderId } })).status;
  const inRedis = async (riderId: string) => (await redis.zscore(LASTSEEN_KEY, riderId)) !== null;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppConfigModule, DbModule, RedisModule, LocationModule] }).compile();
    await moduleRef.init();
    redis = moduleRef.get(RedisService);
    prisma = moduleRef.get(PrismaService);
    store = moduleRef.get(LocationStore);
    location = moduleRef.get(LocationService);
    presence = moduleRef.get(PresenceService);
  });

  afterAll(async () => {
    await store.remove(created);
    await prisma.rider.deleteMany({ where: { id: { in: created } } });
    await prisma.user.deleteMany({ where: { id: { in: created } } });
    await moduleRef.close();
  });

  describe('recording a ping', () => {
    it('stores the position in the GEO set, the last-seen set and the rider’s hash', async () => {
      const riderId = id();
      const now = Date.now();
      const result = await store.record(riderId, { lat: 18.5, lng: 73.8, recordedAtMs: now - 50, heading: 90, speed: 4.5, accuracy: 10 }, now, OFFLINE_AFTER);

      expect(result).toEqual({ accepted: true, cameOnline: true });
      const [geo] = (await redis.geopos(GEO_KEY, riderId)) as [string, string][];
      expect(Number(geo[0])).toBeCloseTo(73.8, 4);
      expect(Number(geo[1])).toBeCloseTo(18.5, 4);
      expect(Number(await redis.zscore(LASTSEEN_KEY, riderId))).toBe(now);

      expect(await store.get(riderId)).toEqual({
        lat: 18.5,
        lng: 73.8,
        heading: 90,
        speed: 4.5,
        accuracy: 10,
        updatedAtMs: now,
        recordedAtMs: now - 50,
      });
    });

    it('gives the rider’s hash an expiry so abandoned riders do not accumulate', async () => {
      const riderId = id();
      await store.record(riderId, ping(), Date.now(), OFFLINE_AFTER);
      const ttl = await redis.pttl(riderKey(riderId));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    });

    it('reports "came online" for the first ping only, while pings keep arriving', async () => {
      const riderId = id();
      const t = Date.now();
      expect((await store.record(riderId, ping(), t, OFFLINE_AFTER)).cameOnline).toBe(true);
      expect((await store.record(riderId, ping(), t + 5_000, OFFLINE_AFTER)).cameOnline).toBe(false);
      expect((await store.record(riderId, ping(), t + 10_000, OFFLINE_AFTER)).cameOnline).toBe(false);
    });

    it('reports "came online" again after the rider has been silent past the window', async () => {
      const riderId = id();
      const t = Date.now();
      await store.record(riderId, ping(), t, OFFLINE_AFTER);
      expect((await store.record(riderId, ping(), t + 59_000, OFFLINE_AFTER)).cameOnline).toBe(false);
      expect((await store.record(riderId, ping(), t + 59_000 + 61_000, OFFLINE_AFTER)).cameOnline).toBe(true);
    });

    it('moves the rider when a newer ping arrives', async () => {
      const riderId = id();
      const t = Date.now();
      await store.record(riderId, ping(18.5, 73.8, t), t, OFFLINE_AFTER);
      await store.record(riderId, ping(18.6, 73.9, t + 5_000), t + 5_000, OFFLINE_AFTER);
      expect(await store.get(riderId)).toMatchObject({ lat: 18.6, lng: 73.9 });
    });

    it('drops a ping older than the stored one, so a delayed packet cannot move the rider back', async () => {
      const riderId = id();
      const t = Date.now();
      await store.record(riderId, ping(18.6, 73.9, t), t, OFFLINE_AFTER);

      const late = await store.record(riderId, ping(10, 10, t - 5_000), t + 1_000, OFFLINE_AFTER);
      expect(late.accepted).toBe(false);
      expect(await store.get(riderId)).toMatchObject({ lat: 18.6, lng: 73.9, updatedAtMs: t });
      expect(Number(await redis.zscore(LASTSEEN_KEY, riderId))).toBe(t);
    });

    it('accepts a ping with the same time as the stored one, so a retry is harmless', async () => {
      const riderId = id();
      const t = Date.now();
      await store.record(riderId, ping(18.5, 73.8, t), t, OFFLINE_AFTER);
      expect((await store.record(riderId, ping(18.5, 73.8, t), t + 100, OFFLINE_AFTER)).accepted).toBe(true);
    });

    it('does not show a previous ping’s heading, speed or accuracy when this ping omits them', async () => {
      const riderId = id();
      const t = Date.now();
      await store.record(riderId, { ...ping(18.5, 73.8, t), heading: 180, speed: 9, accuracy: 5 }, t, OFFLINE_AFTER);
      await store.record(riderId, ping(18.5, 73.8, t + 1000), t + 1000, OFFLINE_AFTER);

      const position = await store.get(riderId);
      expect(position).toMatchObject({ lat: 18.5, lng: 73.8 });
      expect(position!.heading).toBeUndefined();
      expect(position!.speed).toBeUndefined();
      expect(position!.accuracy).toBeUndefined();
    });

    it('returns null for a rider never heard from', async () => {
      expect(await store.get(randomUUID())).toBeNull();
    });

    it('counts exactly one of many simultaneous first pings as "came online"', async () => {
      const riderId = id();
      const t = Date.now();
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.record(riderId, ping(18.5, 73.8, t + i), t + i, OFFLINE_AFTER)));
      expect(results.filter((r) => r.cameOnline)).toHaveLength(1);
    });

    it('ends up with the newest ping when pings race in any order', async () => {
      const riderId = id();
      const t = Date.now();
      const times = Array.from({ length: 30 }, (_, i) => t + i * 10).sort(() => Math.random() - 0.5);
      await Promise.all(times.map((time) => store.record(riderId, ping(18 + (time - t) / 10_000, 73.8, time), t + 1, OFFLINE_AFTER)));
      expect((await store.get(riderId))!.recordedAtMs).toBe(t + 290);
    });
  });

  describe('finding the nearest riders', () => {
    const NOW = Date.now();

    // Each test gets its own patch of map, 45 km from every other, so riders left behind by
    // earlier tests can never appear in its results.
    let arenaCount = 0;
    function newArena() {
      const arena = { lat: 8 + arenaCount++ * 0.4, lng: 76.9 };
      const at = (metres: number) => ({ lat: arena.lat + metres / 111_195, lng: arena.lng }); // due north
      async function riders(offsetsM: number[], heardAt = NOW) {
        const ids: string[] = [];
        for (const metres of offsetsM) {
          const riderId = id();
          ids.push(riderId);
          await store.record(riderId, ping(at(metres).lat, at(metres).lng, heardAt), heardAt, OFFLINE_AFTER);
        }
        return ids;
      }
      return { arena, at, riders };
    }

    it('returns riders closest first, with their distance', async () => {
      const { arena, riders } = newArena();
      const [far, near, middle] = await riders([2_500, 400, 1_200]);
      const found = await store.nearest(arena, 5_000, 10, NOW, OFFLINE_AFTER);

      expect(found.map((f) => f.riderId)).toEqual([near, middle, far]);
      expect(found[0]!.distanceM).toBeCloseTo(400, -1);
      expect(found[1]!.distanceM).toBeCloseTo(1_200, -1);
      expect(found[2]!.distanceM).toBeCloseTo(2_500, -1);
    });

    it('reports distances that agree with an independent great-circle calculation', async () => {
      const { arena, riders } = newArena();
      const [riderId] = await riders([1_800]);
      const [found] = await store.nearest(arena, 5_000, 10, NOW, OFFLINE_AFTER);
      const position = (await store.get(riderId!))!;
      expect(found!.riderId).toBe(riderId);
      expect(found!.distanceM).toBeCloseTo(haversineMeters(arena, position), -1);
    });

    it('leaves out riders beyond the radius', async () => {
      const { arena, riders } = newArena();
      const [inside, outside] = await riders([2_900, 3_100]);
      const found = (await store.nearest(arena, 3_000, 10, NOW, OFFLINE_AFTER)).map((f) => f.riderId);
      expect(found).toEqual([inside]);
      expect(found).not.toContain(outside);
    });

    it('returns at most the number asked for, keeping the closest', async () => {
      const { arena, riders } = newArena();
      const ids = await riders([100, 200, 300, 400, 500]);
      const found = await store.nearest(arena, 5_000, 3, NOW, OFFLINE_AFTER);
      expect(found.map((f) => f.riderId)).toEqual(ids.slice(0, 3));
    });

    it('skips a rider who has gone quiet, even before the sweeper has removed them', async () => {
      const { arena, riders } = newArena();
      const [quiet] = await riders([100], NOW - 90_000); // last heard 90 s ago
      const [active] = await riders([300]);
      const found = (await store.nearest(arena, 5_000, 10, NOW, OFFLINE_AFTER)).map((f) => f.riderId);
      expect(found).toEqual([active]);
      expect(found).not.toContain(quiet);
    });

    it('returns nothing when nobody is near', async () => {
      expect(await store.nearest({ lat: -45, lng: 170 }, 3_000, 10, NOW, OFFLINE_AFTER)).toEqual([]);
    });

    it('finds riders across a hundred-strong crowd quickly and in order', async () => {
      const { arena, riders } = newArena();
      const ids = await riders(Array.from({ length: 100 }, (_, i) => 50 + i * 25));
      const started = performance.now();
      const found = await store.nearest(arena, 5_000, 25, NOW, OFFLINE_AFTER);
      expect(performance.now() - started).toBeLessThan(200);
      expect(found).toHaveLength(25);
      expect(found.map((f) => f.riderId)).toEqual(ids.slice(0, 25));
      const distances = found.map((f) => f.distanceM);
      expect(distances).toEqual([...distances].sort((a, b) => a - b));
    });

    it('works at randomly scattered positions, not just along one line', async () => {
      const { arena } = newArena();
      const points = Array.from({ length: 15 }, () => randomPointNear(arena, 2_000));
      const ids: string[] = [];
      for (const p of points) {
        const riderId = id();
        ids.push(riderId);
        await store.record(riderId, ping(p.lat, p.lng, NOW), NOW, OFFLINE_AFTER);
      }
      const found = await store.nearest(arena, 2_500, 100, NOW, OFFLINE_AFTER);
      expect(found).toHaveLength(15);
      for (const f of found) {
        const p = points[ids.indexOf(f.riderId)]!;
        expect(f.distanceM).toBeCloseTo(haversineMeters(arena, p), -1);
      }
    });
  });

  describe('sweeping silent riders', () => {
    it('removes riders last heard from before the cutoff and keeps the rest', async () => {
      const t = Date.now();
      const stale = id();
      const fresh = id();
      await store.record(stale, ping(), t - 70_000, OFFLINE_AFTER);
      await store.record(fresh, ping(), t - 10_000, OFFLINE_AFTER);

      const removed = await store.sweepStale(t - 60_000);
      expect(removed).toContain(stale);
      expect(removed).not.toContain(fresh);
      expect(await inRedis(stale)).toBe(false);
      expect(await redis.zscore(GEO_KEY, stale)).toBeNull();
      expect(await inRedis(fresh)).toBe(true);
    });

    it('treats the cutoff as exclusive: a rider heard exactly at the cutoff stays', async () => {
      const t = Date.now();
      const edge = id();
      await store.record(edge, ping(), t - 60_000, OFFLINE_AFTER);
      expect(await store.sweepStale(t - 60_000)).not.toContain(edge);
      expect(await inRedis(edge)).toBe(true);
    });

    it('keeps the last known position after removing a rider from the live sets', async () => {
      const t = Date.now();
      const riderId = id();
      await store.record(riderId, ping(18.5, 73.8, t - 90_000), t - 90_000, OFFLINE_AFTER);
      await store.sweepStale(t - 60_000);
      expect(await store.get(riderId)).toMatchObject({ lat: 18.5, lng: 73.8 });
    });

    it('is idempotent: a second sweep finds nothing new', async () => {
      const t = Date.now();
      const riderId = id();
      await store.record(riderId, ping(), t - 80_000, OFFLINE_AFTER);
      expect(await store.sweepStale(t - 60_000)).toContain(riderId);
      expect(await store.sweepStale(t - 60_000)).not.toContain(riderId);
    });

    it('hands each silent rider to exactly one of several simultaneous sweepers', async () => {
      const t = Date.now();
      const silent = Array.from({ length: 60 }, () => id());
      await Promise.all(silent.map((riderId) => store.record(riderId, ping(), t - 80_000, OFFLINE_AFTER)));

      const results = await Promise.all(Array.from({ length: 5 }, () => store.sweepStale(t - 60_000, 20)));
      const mine = results.flat().filter((riderId) => silent.includes(riderId));

      expect(new Set(mine).size).toBe(mine.length); // nobody handed out twice
      // Each sweeper took at most one batch of 20, so whatever was left is picked up next round.
      const rest = await store.sweepStale(t - 60_000, 100);
      expect(new Set([...mine, ...rest.filter((r) => silent.includes(r))]).size).toBe(60);
    });

    it('sweeps more riders than one batch holds', async () => {
      const t = Date.now();
      const silent = Array.from({ length: 1_200 }, () => id());
      const pipeline = redis.pipeline();
      for (const riderId of silent) {
        pipeline.zadd(LASTSEEN_KEY, t - 90_000, riderId);
        pipeline.geoadd(GEO_KEY, centre.lng, centre.lat, riderId);
      }
      await pipeline.exec();

      const swept = await presence.sweep();
      expect(silent.every((riderId) => swept.includes(riderId))).toBe(true);
      expect(await redis.zmscore(LASTSEEN_KEY, ...silent)).toEqual(Array(1_200).fill(null));
    });
  });

  describe('presence in PostgreSQL', () => {
    it('marks a rider ONLINE when they come online, and writes nothing for later pings', async () => {
      const riderId = await dbRider('OFFLINE');
      await location.recordPing(riderId, ping());
      expect(await dbStatus(riderId)).toBe('ONLINE');
      const row = await prisma.rider.findUniqueOrThrow({ where: { id: riderId } });
      expect(row.lastOnlineAt).toBeInstanceOf(Date);

      // A later ping must not touch the row: prove it by changing the row and pinging again.
      await prisma.rider.update({ where: { id: riderId }, data: { lastOnlineAt: new Date(0) } });
      await location.recordPing(riderId, ping(centre.lat, centre.lng, Date.now() + 1));
      expect((await prisma.rider.findUniqueOrThrow({ where: { id: riderId } })).lastOnlineAt).toEqual(new Date(0));
    });

    it('marks a silent rider OFFLINE, and the next ping brings them back', async () => {
      const riderId = await dbRider('OFFLINE');
      await location.recordPing(riderId, ping());
      expect(await dbStatus(riderId)).toBe('ONLINE');

      await sleep(1_300); // longer than the one-second offline window
      const swept = await presence.sweep();
      expect(swept).toContain(riderId);
      expect(await dbStatus(riderId)).toBe('OFFLINE');
      expect(await inRedis(riderId)).toBe(false);

      await location.recordPing(riderId, ping());
      expect(await dbStatus(riderId)).toBe('ONLINE');
      expect(await inRedis(riderId)).toBe(true);
    });

    it('leaves a rider who is still pinging alone', async () => {
      const riderId = await dbRider('OFFLINE');
      await location.recordPing(riderId, ping());
      await presence.sweep();
      expect(await dbStatus(riderId)).toBe('ONLINE');
    });

    it('does not turn an unknown rider id into an error', async () => {
      await expect(presence.markOffline([randomUUID()])).resolves.toBeUndefined();
    });

    it('seeds riders so they can be found straight away, and are online', async () => {
      const riderId = await dbRider('ONLINE');
      await location.seed([{ id: riderId, lat: 30.002, lng: 76.9 }]);
      const found = await store.nearest({ lat: 30.0, lng: 76.9 }, 1_000, 50, Date.now(), OFFLINE_AFTER);
      expect(found.map((f) => f.riderId)).toContain(riderId);
    });

    describe('the race between the sweeper and a ping', () => {
      it('keeps the rider ONLINE when a ping lands between "removed from Redis" and "OFFLINE written"', async () => {
        const riderId = await dbRider('OFFLINE');
        await location.recordPing(riderId, ping());
        expect(await dbStatus(riderId)).toBe('ONLINE');
        await sleep(1_300);

        // The sweeper's two steps, with a ping squeezed in between them.
        const removed = await store.sweepStale(Date.now() - presence.offlineAfterMs);
        expect(removed).toContain(riderId);
        await location.recordPing(riderId, ping(centre.lat, centre.lng, Date.now())); // sees them absent: writes ONLINE
        await presence.markOffline(removed); // would write OFFLINE over it...

        // ...but the rider is live in Redis, so they must end up ONLINE.
        expect(await inRedis(riderId)).toBe(true);
        expect(await dbStatus(riderId)).toBe('ONLINE');
      });

      it('is also right when the ping comes after the OFFLINE write', async () => {
        const riderId = await dbRider('OFFLINE');
        await location.recordPing(riderId, ping());
        await sleep(1_300);

        const removed = await store.sweepStale(Date.now() - presence.offlineAfterMs);
        await presence.markOffline(removed);
        expect(await dbStatus(riderId)).toBe('OFFLINE');

        await location.recordPing(riderId, ping(centre.lat, centre.lng, Date.now()));
        expect(await dbStatus(riderId)).toBe('ONLINE');
      });

      it('never leaves the database disagreeing with Redis after pings and sweeps interleave at random', async () => {
        const riders = await Promise.all(Array.from({ length: 12 }, () => dbRider('OFFLINE')));
        const deadline = Date.now() + 2_500;

        // For a couple of seconds: random riders ping while sweeps run, with a one-second window
        // so riders are constantly going quiet and coming back.
        const pingers = riders.map(async (riderId) => {
          while (Date.now() < deadline) {
            if (Math.random() < 0.55) await location.recordPing(riderId, ping(centre.lat, centre.lng, Date.now()));
            await sleep(Math.random() * 400);
          }
        });
        const sweepers = [0, 1, 2].map(async () => {
          while (Date.now() < deadline) {
            await presence.sweep();
            await sleep(Math.random() * 60);
          }
        });
        await Promise.all([...pingers, ...sweepers]);

        // Settle: everyone pings once more, so each is live in Redis at the end.
        for (const riderId of riders.slice(0, 6)) await location.recordPing(riderId, ping(centre.lat, centre.lng, Date.now() + 1));
        await presence.sweep();

        for (const riderId of riders.slice(0, 6)) {
          expect(await inRedis(riderId), `rider ${riderId} should be live in Redis`).toBe(true);
          expect(await dbStatus(riderId), `rider ${riderId} should be ONLINE in the database`).toBe('ONLINE');
        }
      });
    });
  });
});

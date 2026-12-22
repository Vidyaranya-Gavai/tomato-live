import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { TokenService } from '../auth/token.service.js';
import { type LatLng, randomPointNear } from '../common/geo.js';
import { PrismaService } from '../db/prisma.service.js';
import { LocationService } from '../location/location.service.js';
import type { Role } from '../generated/prisma/enums.js';
import type { CreateActorsBody } from './eval.schemas.js';

export const ACTOR_RADIUS_M = 2_000;

// Stored in place of a password hash. It is not a valid scrypt value, so these
// accounts can never sign in with a password; they are reachable only by the
// token handed back here.
const NO_PASSWORD = '!';

export interface ActorsResult {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

interface NewUser {
  id: string;
  role: Role;
  name: string;
  email: string;
  at: LatLng;
}

@Injectable()
export class EvalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly location: LocationService,
  ) {}

  async createActors(input: CreateActorsBody): Promise<ActorsResult> {
    const place = () => randomPointNear(input.near, ACTOR_RADIUS_M);
    const make = (role: Role, label: string, index: number): NewUser => {
      const id = randomUUID();
      return { id, role, name: `Eval ${label} ${index + 1}`, email: `eval-${label.toLowerCase()}-${id}@eval.local`, at: place() };
    };

    const riders = Array.from({ length: input.riders }, (_, i) => make('RIDER', 'Rider', i));
    const customers = Array.from({ length: input.customers }, (_, i) => make('CUSTOMER', 'Customer', i));
    const owners = Array.from({ length: input.restaurants }, (_, i) => make('RESTAURANT', 'Restaurant', i));
    // A restaurant is its own row; its id (not the owner's) is what orders refer to.
    const restaurants = owners.map((owner, i) => ({ id: randomUUID(), owner, name: `Eval Kitchen ${i + 1}` }));

    const everyone = [...riders, ...customers, ...owners];

    // One transaction: the whole set exists or none of it does.
    await this.prisma.$transaction([
      this.prisma.user.createMany({
        data: everyone.map((u) => ({
          id: u.id,
          role: u.role,
          name: u.name,
          email: u.email,
          passwordHash: NO_PASSWORD,
          // Customers' default drop-off, so a minimal order body is enough.
          defaultLat: u.role === 'CUSTOMER' ? u.at.lat : null,
          defaultLng: u.role === 'CUSTOMER' ? u.at.lng : null,
        })),
      }),
      this.prisma.rider.createMany({
        data: riders.map((r) => ({
          id: r.id,
          capacity: input.rider_capacity,
          // Available straight away, so dispatch can use them before their first ping.
          status: 'ONLINE' as const,
          lastOnlineAt: new Date(),
        })),
      }),
      this.prisma.restaurant.createMany({
        data: restaurants.map((r) => ({
          id: r.id,
          ownerUserId: r.owner.id,
          name: r.name,
          lat: r.owner.at.lat,
          lng: r.owner.at.lng,
        })),
      }),
    ]);

    // Riders also need a position where dispatch looks for them (Redis), not just a row.
    await this.location.seed(riders.map((r) => ({ id: r.id, lat: r.at.lat, lng: r.at.lng })));

    const tokenFor = async (id: string, role: Role) => (await this.tokens.issue({ id, role })).accessToken;
    return {
      riders: await Promise.all(
        riders.map(async (r) => ({ id: r.id, token: await tokenFor(r.id, r.role), capacity: input.rider_capacity })),
      ),
      restaurants: await Promise.all(
        restaurants.map(async (r) => ({ id: r.id, token: await tokenFor(r.owner.id, r.owner.role) })),
      ),
      customers: await Promise.all(customers.map(async (c) => ({ id: c.id, token: await tokenFor(c.id, c.role) }))),
    };
  }
}

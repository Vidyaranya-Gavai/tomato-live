import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { PrismaService } from '../src/db/prisma.service.js';

// Runs against the real Postgres in .env. Every account it creates has an
// "e2e-auth-" email and is removed afterwards.
const PREFIX = 'e2e-auth-';
const newEmail = () => `${PREFIX}${randomUUID()}@example.test`;

describe('auth (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;

  const customer = (email = newEmail(), extra: object = {}) => ({
    role: 'CUSTOMER',
    name: 'Test Customer',
    email,
    password: 'a-good-password',
    ...extra,
  });

  async function cleanup() {
    const owned = { startsWith: PREFIX };
    await prisma.restaurant.deleteMany({ where: { owner: { email: owned } } });
    await prisma.rider.deleteMany({ where: { user: { email: owned } } });
    await prisma.user.deleteMany({ where: { email: owned } });
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  describe('POST /api/auth/register', () => {
    it('creates a customer, signs them in and never stores the password', async () => {
      const body = customer(undefined, { default_lat: 18.52, default_lng: 73.85 });
      const res = await http.post('/api/auth/register').send(body).expect(201);

      expect(res.body).toMatchObject({
        token_type: 'Bearer',
        expires_in: 86_400,
        user: { role: 'CUSTOMER', email: body.email, name: 'Test Customer' },
      });
      expect(res.body.access_token.split('.')).toHaveLength(3);
      expect(res.body.user).not.toHaveProperty('password');
      expect(res.body.user).not.toHaveProperty('passwordHash');

      const row = await prisma.user.findUniqueOrThrow({ where: { email: body.email } });
      expect(row.passwordHash).toMatch(/^scrypt\$/);
      expect(row.passwordHash).not.toContain(body.password);
      expect(row.defaultLat).toBeCloseTo(18.52);
    });

    it('creates the riders row together with a rider', async () => {
      const body = customer(undefined, { role: 'RIDER' });
      const res = await http.post('/api/auth/register').send(body).expect(201);
      const rider = await prisma.rider.findUniqueOrThrow({ where: { id: res.body.user.id } });
      expect(rider).toMatchObject({ capacity: 2, activeLoad: 0, reserved: 0, status: 'OFFLINE' });
    });

    it('creates the restaurant together with a restaurant owner', async () => {
      const body = customer(undefined, {
        role: 'RESTAURANT',
        restaurant: { name: 'Spice Route', lat: 18.5, lng: 73.8 },
      });
      const res = await http.post('/api/auth/register').send(body).expect(201);
      const restaurants = await prisma.restaurant.findMany({ where: { ownerUserId: res.body.user.id } });
      expect(restaurants).toHaveLength(1);
      expect(restaurants[0]).toMatchObject({ name: 'Spice Route', avgPrepMin: 12 });
    });

    it('treats email case and surrounding spaces as the same address', async () => {
      const email = newEmail();
      await http.post('/api/auth/register').send(customer(email)).expect(201);
      const res = await http
        .post('/api/auth/register')
        .send(customer(`  ${email.toUpperCase()} `))
        .expect(409);
      expect(res.body.error.code).toBe('EMAIL_ALREADY_REGISTERED');
    });

    it('lets exactly one of several simultaneous sign-ups for one email win', async () => {
      const body = customer();
      const results = await Promise.all(Array.from({ length: 6 }, () => http.post('/api/auth/register').send(body)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
      expect(await prisma.user.count({ where: { email: body.email } })).toBe(1);
    });

    it('does not allow anyone to register as ADMIN', async () => {
      const res = await http.post('/api/auth/register').send(customer(undefined, { role: 'ADMIN' })).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    it('requires restaurant details for a restaurant owner', async () => {
      const res = await http
        .post('/api/auth/register')
        .send(customer(undefined, { role: 'RESTAURANT' }))
        .expect(400);
      expect(res.body.error.details.errors.map((e: { field: string }) => e.field)).toContain('restaurant');
    });

    it.each([
      ['a short password', { password: 'short' }],
      ['a malformed email', { email: 'not-an-email' }],
      ['an empty name', { name: '   ' }],
      ['an out-of-range latitude', { default_lat: 123 }],
    ])('rejects %s', async (_label, override) => {
      const res = await http.post('/api/auth/register').send(customer(undefined, override)).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('POST /api/auth/login', () => {
    const email = newEmail();

    beforeAll(async () => {
      await http.post('/api/auth/register').send(customer(email)).expect(201);
    });

    it('signs in with the right credentials (200, not 201)', async () => {
      const res = await http.post('/api/auth/login').send({ email, password: 'a-good-password' }).expect(200);
      expect(res.body.user).toMatchObject({ email, role: 'CUSTOMER' });
      expect(res.body.access_token).toBeTruthy();
    });

    it('is not case-sensitive about the email', async () => {
      await http.post('/api/auth/login').send({ email: email.toUpperCase(), password: 'a-good-password' }).expect(200);
    });

    it('answers a wrong password and an unknown email identically', async () => {
      const wrongPassword = await http.post('/api/auth/login').send({ email, password: 'wrong-password' }).expect(401);
      const unknownEmail = await http
        .post('/api/auth/login')
        .send({ email: newEmail(), password: 'a-good-password' })
        .expect(401);

      expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(unknownEmail.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(unknownEmail.body.error.message).toBe(wrongPassword.body.error.message);
    });

    it('refuses an account that has no password set', async () => {
      const noPassword = newEmail();
      await prisma.user.create({ data: { role: 'RIDER', name: 'x', email: noPassword, passwordHash: '!' } });
      await http.post('/api/auth/login').send({ email: noPassword, password: '!' }).expect(401);
    });

    it('rejects a missing body field with a validation error', async () => {
      const res = await http.post('/api/auth/login').send({ email }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('GET /api/auth/me', () => {
    it('returns the profile for a valid token', async () => {
      const registered = await http.post('/api/auth/register').send(customer()).expect(201);
      const res = await http
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${registered.body.access_token}`)
        .expect(200);
      expect(res.body).toEqual(registered.body.user);
    });

    it('answers 401 without a token', async () => {
      const res = await http.get('/api/auth/me').expect(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('answers 401 when the account was deleted after the token was issued', async () => {
      const registered = await http.post('/api/auth/register').send(customer()).expect(201);
      await prisma.user.delete({ where: { id: registered.body.user.id } });
      await http.get('/api/auth/me').set('Authorization', `Bearer ${registered.body.access_token}`).expect(401);
    });
  });

  describe('bootstrap admin', () => {
    it('lets the admin from ADMIN_EMAIL / ADMIN_PASSWORD sign in', async () => {
      const email = process.env.ADMIN_EMAIL;
      const password = process.env.ADMIN_PASSWORD;
      if (!email || !password) return; // not configured in this environment

      const res = await http.post('/api/auth/login').send({ email, password }).expect(200);
      expect(res.body.user.role).toBe('ADMIN');
    });
  });

  describe('public and protected routes', () => {
    it('keeps health open', async () => {
      await http.get('/health').expect(200);
    });

    it('keeps the docs open', async () => {
      await http.get('/docs-json').expect(200);
    });
  });
});

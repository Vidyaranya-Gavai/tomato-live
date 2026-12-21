import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CommonModule } from '../common/common.module.js';
import { DEFAULT_CENTRE } from './eval.schemas.js';
import { EvalController } from './eval.controller.js';
import { EvalService } from './eval.service.js';

async function buildApp(enabled: boolean, createActors = vi.fn().mockResolvedValue({ riders: [], restaurants: [], customers: [] })) {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ EVAL_ENDPOINTS_ENABLED: enabled })] }),
      CommonModule,
    ],
    controllers: [EvalController],
    providers: [{ provide: EvalService, useValue: { createActors } }],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.useLogger(false);
  app.setGlobalPrefix('api');
  await app.init();
  return { app, http: request(app.getHttpServer()), createActors };
}

describe('POST /api/eval/actors', () => {
  describe('when EVAL_ENDPOINTS_ENABLED is off', () => {
    let ctx: Awaited<ReturnType<typeof buildApp>>;
    beforeAll(async () => {
      ctx = await buildApp(false);
    });
    afterAll(() => ctx.app.close());

    it('answers 404 NOT_FOUND and creates nothing', async () => {
      const res = await ctx.http.post('/api/eval/actors').send({ riders: 5 }).expect(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(ctx.createActors).not.toHaveBeenCalled();
    });

    it('looks the same as a route that does not exist', async () => {
      const hidden = await ctx.http.post('/api/eval/actors').send({}).expect(404);
      const missing = await ctx.http.post('/api/eval/nothing-here').send({}).expect(404);
      expect(hidden.body.error.code).toBe(missing.body.error.code);
      expect(hidden.body.error.message).toMatch(/^Cannot POST /);
      expect(missing.body.error.message).toMatch(/^Cannot POST /);
    });

    it('hides the endpoint before it validates the body', async () => {
      await ctx.http.post('/api/eval/actors').send({ riders: -1 }).expect(404);
    });
  });

  describe('when EVAL_ENDPOINTS_ENABLED is on', () => {
    let ctx: Awaited<ReturnType<typeof buildApp>>;
    beforeAll(async () => {
      ctx = await buildApp(true);
    });
    afterAll(() => ctx.app.close());
    beforeEach(() => ctx.createActors.mockClear());

    it('needs no credentials', async () => {
      await ctx.http.post('/api/eval/actors').send({ riders: 1 }).expect(201);
    });

    it('passes the brief’s example body through unchanged', async () => {
      const body = { riders: 3, restaurants: 2, customers: 4, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 };
      await ctx.http.post('/api/eval/actors').send(body).expect(201);
      expect(ctx.createActors).toHaveBeenCalledWith(body);
    });

    it('fills in defaults for anything left out', async () => {
      await ctx.http.post('/api/eval/actors').send({}).expect(201);
      expect(ctx.createActors).toHaveBeenCalledWith({
        riders: 0,
        restaurants: 0,
        customers: 0,
        near: DEFAULT_CENTRE,
        rider_capacity: 2,
      });
    });

    it.each([
      ['a negative count', { riders: -1 }],
      ['a fractional count', { customers: 2.5 }],
      ['a count above the per-request cap', { restaurants: 1001 }],
      ['a non-numeric count', { riders: 'ten' }],
      ['zero capacity', { rider_capacity: 0 }],
      ['absurd capacity', { rider_capacity: 11 }],
      ['an impossible latitude', { near: { lat: 123, lng: 10 } }],
      ['a half-specified location', { near: { lat: 10 } }],
    ])('rejects %s with VALIDATION_FAILED', async (_label, body) => {
      const res = await ctx.http.post('/api/eval/actors').send(body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(ctx.createActors).not.toHaveBeenCalled();
    });
  });
});

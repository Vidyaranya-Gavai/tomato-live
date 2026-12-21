import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { setupApp } from '../app.setup.js';
import { CommonModule } from '../common/common.module.js';
import { PrismaService } from '../db/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { HealthController } from './health.controller.js';

@Controller('probe')
class ProbeController {
  @Get()
  probe() {
    return { ok: true };
  }
}

describe('HealthController', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  const queryRaw = vi.fn();
  const ping = vi.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [CommonModule],
      controllers: [HealthController, ProbeController],
      providers: [
        { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
        { provide: RedisService, useValue: { ping } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    setupApp(app);
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    queryRaw.mockReset().mockResolvedValue([{ '?column?': 1 }]);
    ping.mockReset().mockResolvedValue('PONG');
  });

  it('GET /health is alive without touching any dependency', async () => {
    queryRaw.mockRejectedValue(new Error('db down'));
    ping.mockRejectedValue(new Error('redis down'));
    const res = await http.get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(ping).not.toHaveBeenCalled();
  });

  it('GET /health/ready is ok when Postgres and Redis answer', async () => {
    const res = await http.get('/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'up', redis: 'up' } });
  });

  it('answers 503 and names the database when only Postgres is down', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:5432'));
    const res = await http.get('/health/ready').expect(503);
    expect(res.body.error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { checks: { database: 'down', redis: 'up' } },
      request_id: expect.stringMatching(/^req_/),
    });
  });

  it('answers 503 and names Redis when only Redis is down', async () => {
    ping.mockRejectedValue(new Error('Connection is closed'));
    const res = await http.get('/health/ready').expect(503);
    expect(res.body.error.details.checks).toEqual({ database: 'up', redis: 'down' });
  });

  it('reports both when both are down', async () => {
    queryRaw.mockRejectedValue(new Error('x'));
    ping.mockRejectedValue(new Error('y'));
    const res = await http.get('/health/ready').expect(503);
    expect(res.body.error.details.checks).toEqual({ database: 'down', redis: 'down' });
  });

  it('does not leak the failure reason to the client', async () => {
    queryRaw.mockRejectedValue(new Error('password authentication failed for user "postgres_user"'));
    const res = await http.get('/health/ready').expect(503);
    expect(JSON.stringify(res.body)).not.toMatch(/password|postgres_user|ECONNREFUSED/);
  });

  it('keeps health outside /api while other routes live under it', async () => {
    await http.get('/api/health').expect(404);
    await http.get('/api/probe').expect(200);
    await http.get('/probe').expect(404);
  });

  it('keeps the docs outside /api', async () => {
    await http.get('/docs-json').expect(200);
  });
});

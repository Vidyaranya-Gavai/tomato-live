import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { vi } from 'vitest';

// Limiting is switched OFF with a tiny limit configured: the off switch must win.
vi.hoisted(() => {
  process.env.RATE_LIMIT_ENABLED = 'false';
  process.env.RATE_LIMIT_PER_MINUTE = '1';
});

import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';
import { LIMITS } from '../src/rate-limit/rate-limit.decorators.js';

describe('rate limiting switched off (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
  });

  afterAll(() => app.close());

  it('applies neither the global budget nor the stricter route limits', async () => {
    const http = request(app.getHttpServer());
    for (let i = 0; i < 5; i++) await http.get('/health').expect(200);
    for (let i = 0; i < LIMITS.login + 3; i++) {
      const res = await http.post('/api/auth/login').send({ email: 'nobody@example.test', password: 'x' });
      expect(res.status).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    }
  });
});

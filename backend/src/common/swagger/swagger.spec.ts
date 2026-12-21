import { Body, Controller, Get, type INestApplication, Param, Post } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { CommonModule } from '../common.module.js';
import { ApiErrorResponses } from './api-error-responses.decorator.js';
import { BEARER_AUTH, setupSwagger } from './setup-swagger.js';

const createSchema = z.object({
  name: z.string().min(1),
  qty: z.number().int().positive(),
});

@Controller('probe')
class ProbeController {
  @Post()
  @ApiBearerAuth(BEARER_AUTH)
  @ApiErrorResponses(400, 401, 409)
  create(@Body({ schema: createSchema }) body: z.infer<typeof createSchema>) {
    return body;
  }

  @Get(':id')
  find(@Param('id', { schema: z.uuid() }) id: string) {
    return { id };
  }
}

describe('swagger', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [CommonModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    setupSwagger(app);
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves Swagger UI at /docs without needing authentication', async () => {
    const res = await http.get('/docs').redirects(1).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toMatch(/swagger/i);
  });

  it('serves the OpenAPI document at /docs-json', async () => {
    const res = await http.get('/docs-json').expect(200);
    expect(res.body.openapi).toMatch(/^3\./);
    expect(res.body.info.title).toBe('Tomato Live API');
    expect(res.body.components.securitySchemes[BEARER_AUTH]).toMatchObject({ type: 'http', scheme: 'bearer' });
  });

  it('lists its own document route', async () => {
    const res = await http.get('/docs-json').expect(200);
    expect(res.body.paths['/docs-json']).toBeDefined();
  });

  it('derives request bodies from the zod schemas', async () => {
    const res = await http.get('/docs-json').expect(200);
    const post = res.body.paths['/probe'].post;
    const schema = post.requestBody.content['application/json'].schema;
    const resolved = schema.$ref ? res.body.components.schemas[schema.$ref.split('/').pop()] : schema;
    expect(resolved.required).toEqual(expect.arrayContaining(['name', 'qty']));
    expect(resolved.properties.qty.type).toBe('integer');
  });

  it('documents the standard error body on the listed statuses', async () => {
    const res = await http.get('/docs-json').expect(200);
    const responses = res.body.paths['/probe'].post.responses;
    for (const status of ['400', '401', '409']) {
      expect(responses[status].content['application/json'].schema.properties.error.properties.code.enum).toContain(
        'VALIDATION_FAILED',
      );
    }
    expect(res.body.paths['/probe'].post.security).toEqual([{ [BEARER_AUTH]: [] }]);
  });

  it('keeps unknown routes on the standard error format', async () => {
    const res = await http.get('/docz').expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

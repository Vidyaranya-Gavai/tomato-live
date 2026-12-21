import { Body, Controller, Get, type INestApplication, Param, Post, Query } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { CommonModule } from '../common.module.js';

const createSchema = z.object({
  name: z.string().trim().min(1).max(50),
  qty: z.number().int().positive(),
  items: z.array(z.object({ sku: z.string(), price: z.number().nonnegative() })).min(1),
  note: z.string().optional(),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  active: z.stringbool().default(false),
});

const strictSchema = z.strictObject({ id: z.string() });

@Controller('probe')
class ProbeController {
  @Post('create')
  create(@Body({ schema: createSchema }) body: z.infer<typeof createSchema>) {
    return body;
  }

  @Get('list')
  list(@Query({ schema: listQuerySchema }) query: z.infer<typeof listQuerySchema>) {
    return query;
  }

  @Get('item/:id')
  item(@Param('id', { schema: z.uuid() }) id: string) {
    return { id };
  }

  @Post('strict')
  strict(@Body({ schema: strictSchema }) body: z.infer<typeof strictSchema>) {
    return body;
  }
}

const valid = { name: 'Paneer', qty: 2, items: [{ sku: 'a', price: 10 }] };

describe('request validation', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [CommonModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  it('passes a valid body through', async () => {
    const res = await http.post('/probe/create').send(valid).expect(201);
    expect(res.body).toEqual(valid);
  });

  it('trims strings and strips unknown keys from the handler input', async () => {
    const res = await http
      .post('/probe/create')
      .send({ ...valid, name: '  Paneer  ', role: 'admin', extra: 1 })
      .expect(201);
    expect(res.body.name).toBe('Paneer');
    expect(res.body).not.toHaveProperty('role');
    expect(res.body).not.toHaveProperty('extra');
  });

  it('answers 400 VALIDATION_FAILED with one entry per bad field', async () => {
    const res = await http
      .post('/probe/create')
      .send({ name: '', qty: 'two', items: [{ sku: 'a', price: -1 }] })
      .expect(400);

    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      request_id: expect.stringMatching(/^req_/),
    });
    const fields = res.body.error.details.errors.map((e: { field: string }) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['name', 'qty', 'items[0].price']));
    for (const e of res.body.error.details.errors) {
      expect(e).toEqual({ field: expect.any(String), message: expect.any(String) });
    }
  });

  it('reports missing required fields', async () => {
    const res = await http.post('/probe/create').send({}).expect(400);
    const fields = res.body.error.details.errors.map((e: { field: string }) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['name', 'qty', 'items']));
  });

  it('rejects null where a value is required', async () => {
    const res = await http.post('/probe/create').send({ ...valid, name: null }).expect(400);
    expect(res.body.error.details.errors[0].field).toBe('name');
  });

  it('marks a wrong root type with field "$"', async () => {
    const res = await http.post('/probe/create').send([1, 2]).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details.errors[0].field).toBe('$');
  });

  it('rejects unknown keys when a schema is strict', async () => {
    await http.post('/probe/strict').send({ id: 'x' }).expect(201);
    const res = await http.post('/probe/strict').send({ id: 'x', admin: true }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('coerces and defaults query strings', async () => {
    const res = await http.get('/probe/list?limit=5&active=true').expect(200);
    expect(res.body).toEqual({ limit: 5, active: true });
    expect((await http.get('/probe/list').expect(200)).body).toEqual({ limit: 20, active: false });
  });

  it('rejects out-of-range and non-numeric query values', async () => {
    const res = await http.get('/probe/list?limit=1000&active=maybe').expect(400);
    const fields = res.body.error.details.errors.map((e: { field: string }) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['limit', 'active']));
  });

  it('validates path params', async () => {
    const id = '3f2b8c1e-7a44-4a06-9d0e-5b9f3c1d2a10';
    expect((await http.get(`/probe/item/${id}`).expect(200)).body).toEqual({ id });
    const res = await http.get('/probe/item/not-a-uuid').expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('ignores __proto__ keys instead of polluting the prototype', async () => {
    await http
      .post('/probe/create')
      .set('Content-Type', 'application/json')
      .send(`{"name":"a","qty":1,"items":[{"sku":"a","price":1}],"__proto__":{"polluted":true}}`)
      .expect(201);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  Get,
  type INestApplication,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CommonModule } from '../common.module.js';
import { AppException } from './app.exception.js';
import { ERROR_STATUS, type ErrorCode } from './error-codes.js';

class DenyGuard implements CanActivate {
  canActivate(): boolean {
    throw new UnauthorizedException();
  }
}

@Controller('probe')
class ProbeController {
  @Get('app-exception')
  appException() {
    throw new AppException('INVALID_TRANSITION', 'Cannot move order from PLACED to READY', {
      from: 'PLACED',
      to: 'READY',
      allowed: ['ACCEPTED', 'CANCELLED'],
    });
  }

  @Get('validation')
  validation() {
    throw new BadRequestException(['name: must not be empty', 'qty: must be a number']);
  }

  @Get('plain-bad-request')
  plainBadRequest() {
    throw new BadRequestException('Something is off');
  }

  @Get('unexpected')
  unexpected() {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2');
  }

  @Get('guarded')
  @UseGuards(DenyGuard)
  guarded() {
    return 'unreachable';
  }

  @Post('echo')
  echo(@Body() body: unknown) {
    return body;
  }
}

describe('error handling', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [CommonModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    // The filter logs unexpected errors; keep test output quiet.
    app.useLogger(false);
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  it('formats an AppException with its code, status and details', async () => {
    const res = await http.get('/probe/app-exception').expect(409);
    expect(res.body).toEqual({
      error: {
        code: 'INVALID_TRANSITION',
        message: 'Cannot move order from PLACED to READY',
        details: { from: 'PLACED', to: 'READY', allowed: ['ACCEPTED', 'CANCELLED'] },
        request_id: expect.stringMatching(/^req_[0-9a-f]{16}$/),
      },
    });
  });

  it('puts the same request id in the body and the X-Request-Id header', async () => {
    const res = await http.get('/probe/app-exception');
    expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
  });

  it('turns a ValidationPipe-style array into VALIDATION_FAILED', async () => {
    const res = await http.get('/probe/validation').expect(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: {
        errors: [
          { field: '$', message: 'name: must not be empty' },
          { field: '$', message: 'qty: must be a number' },
        ],
      },
    });
  });

  it('maps a plain 400 to BAD_REQUEST', async () => {
    const res = await http.get('/probe/plain-bad-request').expect(400);
    expect(res.body.error).toMatchObject({ code: 'BAD_REQUEST', message: 'Something is off' });
    expect(res.body.error.details).toBeUndefined();
  });

  it('answers an unknown route with NOT_FOUND and a request id', async () => {
    const res = await http.get('/does-not-exist').expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.request_id).toMatch(/^req_/);
  });

  it('answers a guard rejection with UNAUTHENTICATED and a request id', async () => {
    const res = await http.get('/probe/guarded').expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(res.headers['x-request-id']).toBe(res.body.error.request_id);
  });

  it('hides the cause of an unexpected error', async () => {
    const res = await http.get('/probe/unexpected').expect(500);
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error' });
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|hunter2|10\.0\.0\.5/);
  });

  it('answers malformed JSON with a 400 in the standard shape', async () => {
    const res = await http.post('/probe/echo').set('Content-Type', 'application/json').send('{"a":').expect(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
    expect(res.body.error.request_id).toMatch(/^req_/);
  });

  it('answers an oversized body with PAYLOAD_TOO_LARGE', async () => {
    const res = await http
      .post('/probe/echo')
      .send({ blob: 'x'.repeat(300 * 1024) })
      .expect(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('echoes a safe incoming X-Request-Id', async () => {
    const res = await http.get('/probe/app-exception').set('X-Request-Id', 'trace-123.abc').expect(409);
    expect(res.headers['x-request-id']).toBe('trace-123.abc');
    expect(res.body.error.request_id).toBe('trace-123.abc');
  });

  it('replaces an unsafe incoming X-Request-Id', async () => {
    const res = await http.get('/probe/app-exception').set('X-Request-Id', 'bad id with spaces!').expect(409);
    expect(res.body.error.request_id).toMatch(/^req_[0-9a-f]{16}$/);
  });

  it('keeps each error code paired with an HTTP status in the 4xx/5xx range', () => {
    for (const [code, status] of Object.entries(ERROR_STATUS) as [ErrorCode, number][]) {
      expect(status, code).toBeGreaterThanOrEqual(400);
      expect(status, code).toBeLessThan(600);
    }
  });
});

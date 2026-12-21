import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { AppException } from '../common/errors/app.exception.js';
import type { Env } from '../config/env.schema.js';
import { verifyWebhookSignature } from './webhook-signature.js';

// Runs before the body is validated or used: nothing in an unsigned or forged
// request is trusted, not even its shape. (Malformed JSON is rejected earlier still,
// by the body parser.)
@Injectable()
export class WebhookSignatureGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RawBodyRequest<Request>>();

    // The signature covers the exact bytes the provider sent. NestFactory.create must
    // be called with { rawBody: true } to keep them.
    if (!request.rawBody) {
      throw new AppException('BAD_REQUEST', 'Expected a JSON request body');
    }

    verifyWebhookSignature({
      secret: this.config.get('PAYMENT_WEBHOOK_SECRET', { infer: true }),
      header: request.header('x-signature'),
      rawBody: request.rawBody,
      nowSeconds: Math.floor(Date.now() / 1000),
      toleranceSeconds: this.config.get('WEBHOOK_TOLERANCE_SECONDS', { infer: true }),
    });
    return true;
  }
}

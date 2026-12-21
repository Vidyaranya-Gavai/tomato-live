import { type CanActivate, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppException } from '../common/errors/app.exception.js';
import type { Env } from '../config/env.schema.js';

// The eval endpoints create accounts without credentials, so they exist only
// while EVAL_ENDPOINTS_ENABLED is on. When it is off they answer exactly like a
// route that was never registered.
@Injectable()
export class EvalEnabledGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(): boolean {
    if (!this.config.get('EVAL_ENDPOINTS_ENABLED', { infer: true })) {
      throw new AppException('NOT_FOUND', 'Cannot POST /api/eval/actors');
    }
    return true;
  }
}

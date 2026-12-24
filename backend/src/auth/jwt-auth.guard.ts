import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { AppException } from '../common/errors/app.exception.js';
import { IS_PUBLIC_KEY, QUERY_TOKEN_KEY } from './auth.decorators.js';
import type { AuthedRequest } from './auth.types.js';
import { TokenService } from './token.service.js';

// Registered globally: every route needs a valid bearer token unless it is @Public().
// Secure by default, so a forgotten decorator means "locked", not "open".
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<AuthedRequest>();
    const allowQuery = this.reflector.getAllAndOverride<boolean>(QUERY_TOKEN_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const token = this.extractBearerToken(request) ?? (allowQuery ? this.extractQueryToken(request) : undefined);
    if (!token) {
      http.getResponse<Response>().setHeader('WWW-Authenticate', 'Bearer');
      throw new AppException('UNAUTHENTICATED', 'Missing bearer token');
    }

    try {
      request.user = await this.tokens.verify(token);
    } catch (error) {
      http.getResponse<Response>().setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      throw error;
    }
    return true;
  }

  // Only on routes marked @AcceptQueryToken(). Two spellings are common for it. Anything but a plain string
  // (?access_token=a&access_token=b, ?access_token[x]=1) is ignored rather than guessed at.
  private extractQueryToken(request: AuthedRequest): string | undefined {
    for (const name of ['access_token', 'token']) {
      const value = request.query[name];
      if (typeof value === 'string' && value) return value;
    }
    return undefined;
  }

  private extractBearerToken(request: AuthedRequest): string | undefined {
    const [scheme, token] = (request.headers.authorization ?? '').split(' ');
    return scheme?.toLowerCase() === 'bearer' && token ? token : undefined;
  }
}

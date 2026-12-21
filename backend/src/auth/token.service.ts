import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import { AppException } from '../common/errors/app.exception.js';
import { parseDurationSeconds } from '../config/duration.js';
import type { Env } from '../config/env.schema.js';
import { Role } from '../generated/prisma/enums.js';
import type { AuthUser } from './auth.types.js';

// A token we signed ourselves must still have exactly this shape.
const claimsSchema = z.object({
  sub: z.uuid(),
  role: z.enum(Object.values(Role) as [Role, ...Role[]]),
});

export interface IssuedToken {
  accessToken: string;
  expiresIn: number; // seconds
}

@Injectable()
export class TokenService {
  private readonly expiresIn: number;

  constructor(
    private readonly jwt: JwtService,
    config: ConfigService<Env, true>,
  ) {
    this.expiresIn = parseDurationSeconds(config.get('JWT_EXPIRES_IN', { infer: true }));
  }

  async issue(user: AuthUser): Promise<IssuedToken> {
    const accessToken = await this.jwt.signAsync({ sub: user.id, role: user.role }, { expiresIn: this.expiresIn });
    return { accessToken, expiresIn: this.expiresIn };
  }

  // Throws UNAUTHENTICATED for anything that is not a valid, unexpired token of ours.
  async verify(token: string): Promise<AuthUser> {
    let payload: unknown;
    try {
      // Pin the algorithm so a token cannot pick its own ("none", RS256 confusion).
      payload = await this.jwt.verifyAsync(token, { algorithms: ['HS256'] });
    } catch (error) {
      const expired = error instanceof Error && error.name === 'TokenExpiredError';
      throw new AppException('UNAUTHENTICATED', expired ? 'Token has expired' : 'Invalid token');
    }
    const claims = claimsSchema.safeParse(payload);
    if (!claims.success) throw new AppException('UNAUTHENTICATED', 'Invalid token');
    return { id: claims.data.sub, role: claims.data.role };
  }
}

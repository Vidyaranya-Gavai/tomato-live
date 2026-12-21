import { Injectable } from '@nestjs/common';
import { AppException } from '../common/errors/app.exception.js';
import { PrismaService } from '../db/prisma.service.js';
import type { LoginBody, RegisterBody } from './auth.schemas.js';
import { PasswordService } from './password.service.js';
import { TokenService } from './token.service.js';
import type { Role } from '../generated/prisma/enums.js';

export interface PublicUser {
  id: string;
  role: Role;
  name: string;
  email: string;
}

export interface AuthResult {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: PublicUser;
}

const UNIQUE_VIOLATION = 'P2002';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
  ) {}

  async register(body: RegisterBody): Promise<AuthResult> {
    const passwordHash = await this.passwords.hash(body.password);

    try {
      const user = await this.prisma.user.create({
        data: {
          role: body.role,
          name: body.name,
          email: body.email,
          passwordHash,
          defaultLat: body.default_lat,
          defaultLng: body.default_lng,
          // Role-specific rows are created in the same statement as the user:
          // a rider with no riders row (or the reverse) can never exist.
          ...(body.role === 'RIDER' && { rider: { create: {} } }),
          ...(body.role === 'RESTAURANT' && {
            restaurants: {
              create: {
                name: body.restaurant.name,
                lat: body.restaurant.lat,
                lng: body.restaurant.lng,
                avgPrepMin: body.restaurant.avg_prep_min,
              },
            },
          }),
        },
      });
      return this.result(user);
    } catch (error) {
      // The unique index is the real guard; a "find first" check would race.
      if (typeof error === 'object' && error !== null && (error as { code?: string }).code === UNIQUE_VIOLATION) {
        throw new AppException('EMAIL_ALREADY_REGISTERED', 'An account with this email already exists');
      }
      throw error;
    }
  }

  async login(body: LoginBody): Promise<AuthResult> {
    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    // Verify even when there is no user, then decide: the answer and the time
    // taken are the same for an unknown email and a wrong password.
    const passwordMatches = await this.passwords.verify(body.password, user?.passwordHash);
    if (!user || !passwordMatches) {
      throw new AppException('INVALID_CREDENTIALS', 'Invalid email or password');
    }
    return this.result(user);
  }

  async getProfile(userId: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    // A valid token for a user that no longer exists.
    if (!user) throw new AppException('UNAUTHENTICATED', 'Account no longer exists');
    return this.toPublic(user);
  }

  private async result(user: PublicUser): Promise<AuthResult> {
    const { accessToken, expiresIn } = await this.tokens.issue({ id: user.id, role: user.role });
    return { access_token: accessToken, token_type: 'Bearer', expires_in: expiresIn, user: this.toPublic(user) };
  }

  private toPublic(user: PublicUser): PublicUser {
    return { id: user.id, role: user.role, name: user.name, email: user.email };
  }
}

import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppException } from '../common/errors/app.exception.js';
import type { Role } from '../generated/prisma/enums.js';
import { ROLES_KEY } from './auth.decorators.js';
import type { AuthedRequest } from './auth.types.js';

// Registered globally, right after JwtAuthGuard. Enforces @Roles(...) where it is
// declared; routes without it are open to any signed-in user. Fine-grained
// ownership ("is this YOUR order?") is checked in the services, not here.
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const { user } = context.switchToHttp().getRequest<AuthedRequest>();
    // No user means the route was @Public() yet also asks for roles: a coding mistake. Deny.
    if (!user || !required.includes(user.role)) {
      throw new AppException('FORBIDDEN', 'You do not have permission to do this', { required_roles: required });
    }
    return true;
  }
}

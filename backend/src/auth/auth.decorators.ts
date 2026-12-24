import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Role } from '../generated/prisma/enums.js';
import type { AuthedRequest, AuthUser } from './auth.types.js';

export const IS_PUBLIC_KEY = 'auth:public';
export const ROLES_KEY = 'auth:roles';
export const QUERY_TOKEN_KEY = 'auth:query-token';

// Every route requires a valid token by default. This opens one up
// (login, register, health probes, the signed payment webhook).
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

// Lets this route take the token from the query string (?access_token=...) when there is no Authorization
// header. For streams opened by a browser's EventSource, which cannot set headers. A token in a URL can end up
// in access logs and browser history, so it is allowed only where nothing else works.
export const AcceptQueryToken = () => SetMetadata(QUERY_TOKEN_KEY, true);

// Restricts a route or controller to these roles. Without it, any signed-in user may call it.
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

// The caller, as read from the token: { id, role }.
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  const request = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!request.user) throw new Error('CurrentUser used on a route the auth guard did not protect');
  return request.user;
});

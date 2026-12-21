import type { Request } from 'express';
import type { Role } from '../generated/prisma/enums.js';

// What a verified token tells us about the caller. Nothing else is trusted
// from the token, and nothing is looked up per request.
export interface AuthUser {
  id: string;
  role: Role;
}

export type AuthedRequest = Request & { user?: AuthUser };

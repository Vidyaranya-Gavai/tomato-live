import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { AppException } from '../errors/app.exception.js';

const uuid = z.uuid();

interface UuidParamOptions {
  // The path parameter, e.g. 'id' for /orders/:id
  name: string;
  // The 404 message, e.g. 'Order not found'
  notFound: string;
}

// A path id that is not a UUID cannot name anything, so it is a 404 ("no such
// order"), not a 400. This also stops a malformed id from ever reaching PostgreSQL.
//   get(@UuidParam({ name: 'id', notFound: 'Order not found' }) id: string)
export const UuidParam = createParamDecorator((options: UuidParamOptions, ctx: ExecutionContext): string => {
  const value = ctx.switchToHttp().getRequest<Request>().params[options.name];
  if (typeof value !== 'string' || !uuid.safeParse(value).success) {
    throw new AppException('NOT_FOUND', options.notFound);
  }
  return value;
});

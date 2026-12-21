import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const REQUEST_ID_HEADER = 'X-Request-Id';

// Accept a caller's id only if it is short and plain, because it ends up in
// logs and response headers.
const SAFE_ID = /^[\w.-]{1,128}$/;

// Gives the response an id (the caller's if it is safe, otherwise a new one)
// and returns it. Safe to call more than once: the first id sticks.
export function assignRequestId(req: Request, res: Response): string {
  const existing = res.getHeader(REQUEST_ID_HEADER);
  if (typeof existing === 'string') return existing;

  const incoming = req.header(REQUEST_ID_HEADER);
  const id = incoming && SAFE_ID.test(incoming) ? incoming : `req_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
}

// Runs before routing, so responses carry an id even for 404s and requests that
// a guard rejects. Failures that happen earlier still (e.g. a malformed JSON body,
// rejected by the body parser) get theirs from the exception filter.
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  assignRequestId(req, res);
  next();
}

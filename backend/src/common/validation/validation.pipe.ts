import { StandardSchemaValidationPipe, type StandardSchemaValidationPipeOptions } from '@nestjs/common';
import { AppException } from '../errors/app.exception.js';

// The issue type comes from Nest's own options, so we don't depend on
// @standard-schema/spec directly.
type Issue = Parameters<NonNullable<StandardSchemaValidationPipeOptions['exceptionFactory']>>[0][number];

export interface FieldError {
  // Dotted path to the offending value, e.g. "items[0].qty". "$" means the whole body.
  field: string;
  message: string;
}

function formatPath(path: Issue['path']): string {
  if (!path || path.length === 0) return '$';
  let out = '';
  for (const segment of path) {
    const key = typeof segment === 'object' ? segment.key : segment;
    if (typeof key === 'number') out += `[${key}]`;
    else out += out === '' ? String(key) : `.${String(key)}`;
  }
  return out;
}

export function toFieldErrors(issues: readonly Issue[]): FieldError[] {
  return issues.map((issue) => ({ field: formatPath(issue.path), message: issue.message }));
}

// How to validate a request: declare a zod schema on the parameter.
//   create(@Body({ schema: createOrderSchema }) body: CreateOrder)
//   find(@Param('id', { schema: z.uuid() }) id: string)
//   list(@Query({ schema: listQuerySchema }) query: ListQuery)
// The handler receives the schema's OUTPUT: coerced, defaulted, unknown keys stripped.
// A parameter with no `schema` is NOT validated, so always declare one.
export function createValidationPipe(): StandardSchemaValidationPipe {
  return new StandardSchemaValidationPipe({
    exceptionFactory: (issues) =>
      new AppException('VALIDATION_FAILED', 'Request validation failed', { errors: toFieldErrors(issues) }),
  });
}

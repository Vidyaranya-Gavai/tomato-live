import { applyDecorators } from '@nestjs/common';
import { ApiResponse, type ApiResponseSchemaHost } from '@nestjs/swagger';
import { ERROR_STATUS } from '../errors/error-codes.js';

const DESCRIPTIONS: Record<number, string> = {
  400: 'Validation failed or malformed request',
  401: 'Missing, invalid or expired credentials',
  403: 'Authenticated, but not allowed to do this',
  404: 'Resource not found',
  409: 'Conflicts with the current state',
  413: 'Request body too large',
  422: 'Request understood but cannot be processed',
  429: 'Too many requests',
  500: 'Unexpected server error',
  503: 'A required dependency is unavailable',
};

// Matches ErrorResponse in errors/error-codes.ts.
const ERROR_SCHEMA: ApiResponseSchemaHost['schema'] = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'request_id'],
      properties: {
        code: { type: 'string', enum: Object.keys(ERROR_STATUS), example: 'VALIDATION_FAILED' },
        message: { type: 'string', example: 'Request validation failed' },
        details: { type: 'object', additionalProperties: true },
        request_id: { type: 'string', example: 'req_8f2c4a91d03b7e65' },
      },
    },
  },
};

// Documents the standard error body for each status an endpoint can return:
//   @ApiErrorResponses(400, 401, 409)
export function ApiErrorResponses(...statuses: number[]) {
  return applyDecorators(
    ...statuses.map((status) =>
      ApiResponse({ status, description: DESCRIPTIONS[status] ?? 'Error', schema: ERROR_SCHEMA }),
    ),
  );
}

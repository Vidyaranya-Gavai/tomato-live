import { HttpException } from '@nestjs/common';
import { ERROR_STATUS, type ErrorCode } from './error-codes.js';

// Throw this for any business-rule failure:
//   throw new AppException('INVALID_TRANSITION', 'Cannot move order from PLACED to READY',
//     { from: 'PLACED', to: 'READY', allowed: ['ACCEPTED', 'CANCELLED'] });
// The HTTP status comes from the code, so a code can't be paired with the wrong one.
export class AppException extends HttpException {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, ERROR_STATUS[code]);
  }
}

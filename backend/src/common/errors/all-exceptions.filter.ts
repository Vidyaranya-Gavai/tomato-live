import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AppException } from './app.exception.js';
import type { ErrorCode, ErrorResponse } from './error-codes.js';
import { assignRequestId } from '../request-id.middleware.js';

// Codes for exceptions thrown by Nest itself (guards, pipes, routing, body parser)
// rather than by our own code. Anything not listed falls back by status class.
const CODE_BY_STATUS: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: 'BAD_REQUEST',
  [HttpStatus.UNAUTHORIZED]: 'UNAUTHENTICATED',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.CONFLICT]: 'CONFLICT',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'PAYLOAD_TOO_LARGE',
  [HttpStatus.TOO_MANY_REQUESTS]: 'RATE_LIMITED',
};

interface Normalised {
  status: number;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

// The single place that decides what an error looks like on the wire.
// Every thrown value, including ones we did not expect, ends up as ErrorResponse.
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      this.logger.error(exception);
      return;
    }
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const requestId = assignRequestId(http.getRequest<Request>(), res);

    // Failure after the response started, e.g. an SSE stream breaking mid-way.
    // Headers are gone, so all we can do is log and close.
    if (res.headersSent) {
      this.logger.error(`[${requestId}] error after response started`, exception);
      res.end();
      return;
    }

    const { status, code, message, details } = this.normalise(exception);

    if (status >= 500) {
      this.logger.error(`[${requestId}] ${code}: ${message}`, exception instanceof Error ? exception.stack : exception);
    }

    const body: ErrorResponse = {
      error: { code, message, ...(details ? { details } : {}), request_id: requestId },
    };
    res.status(status).json(body);
  }

  private normalise(exception: unknown): Normalised {
    if (exception instanceof AppException) {
      return {
        status: exception.getStatus(),
        code: exception.code,
        message: exception.message,
        details: exception.details,
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= 500) {
        // Never echo internals of a server-side failure to the client.
        return { status, code: 'INTERNAL_ERROR', message: 'Internal server error' };
      }
      const payload = exception.getResponse();
      const raw = typeof payload === 'string' ? payload : (payload as { message?: unknown }).message;

      // Our own validation pipe throws an AppException (handled above). This covers
      // any other source that reports failures as an array of strings, such as
      // Nest's class-validator ValidationPipe, in the same shape.
      if (status === HttpStatus.BAD_REQUEST && Array.isArray(raw)) {
        return {
          status,
          code: 'VALIDATION_FAILED',
          message: 'Request validation failed',
          details: { errors: raw.map((message) => ({ field: '$', message: String(message) })) },
        };
      }

      return {
        status,
        code: CODE_BY_STATUS[status] ?? 'BAD_REQUEST',
        message: typeof raw === 'string' && raw.length > 0 ? raw : exception.message,
      };
    }

    // Errors raised outside Nest's own types, e.g. by body-parser: they carry a
    // numeric `status` / `statusCode` for client-side faults.
    const httpStatus = this.statusOf(exception);
    if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
      return {
        status: httpStatus,
        code: CODE_BY_STATUS[httpStatus] ?? 'BAD_REQUEST',
        message: httpStatus === HttpStatus.PAYLOAD_TOO_LARGE ? 'Request body too large' : 'Malformed request',
      };
    }

    return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' };
  }

  private statusOf(exception: unknown): number | undefined {
    if (typeof exception !== 'object' || exception === null) return undefined;
    const e = exception as { status?: unknown; statusCode?: unknown };
    const value = e.status ?? e.statusCode;
    return typeof value === 'number' ? value : undefined;
  }
}

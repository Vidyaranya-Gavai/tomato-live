import { Injectable } from '@nestjs/common';
import { type ExecutionContext } from '@nestjs/common';
import { normalizeIp, ThrottlerGuard, type ThrottlerLimitDetail } from '@nestjs/throttler';
import { AppException } from '../common/errors/app.exception.js';
import type { AuthedRequest } from '../auth/auth.types.js';

// Who a request counts against: the signed-in user, otherwise the client IP.
// This guard runs after the auth guards, so `request.user` is already set.
// An IPv6 client is counted as its whole /64 network, so rotating through the addresses
// of one connection does not escape the limit.
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  protected override async getTracker(request: Record<string, unknown>): Promise<string> {
    const user = (request as unknown as AuthedRequest).user;
    if (user) return `user:${user.id}`;
    return `ip:${normalizeIp(String(request.ip), this.ipv6SubnetPrefix)}`;
  }

  // The same error shape as everywhere else, plus how long to wait.
  // (The Retry-After header has already been set by the time this runs.)
  protected override async throwThrottlingException(
    _context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    throw new AppException('RATE_LIMITED', `Too many requests. Try again in ${detail.timeToBlockExpire} seconds`, {
      retry_after_seconds: detail.timeToBlockExpire,
      limit: detail.limit,
      window_seconds: Math.ceil(detail.ttl / 1000),
    });
  }
}

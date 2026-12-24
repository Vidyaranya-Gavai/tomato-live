import { Controller, Get, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AcceptQueryToken, CurrentUser } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth.types.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { UuidParam } from '../common/validation/uuid-param.decorator.js';
import { LIMITS, RateLimit } from '../rate-limit/rate-limit.decorators.js';
import { TrackingService } from './tracking.service.js';

const STREAM_EXAMPLE = `retry: 3000

event: snapshot
data: {"order_id":"…","status":"READY","payment_status":"PAID","rider_id":"…","rider_location":{"lat":12.9716,"lng":77.5946,"updated_at":"2026-12-25T10:00:00.000Z","stale":false},"eta_seconds":540,"eta_at":"2026-12-25T10:09:00.000Z","phase":"rider_to_restaurant","pickup":{"lat":12.97,"lng":77.59},"dropoff":{"lat":12.98,"lng":77.6},"updated_at":"2026-12-25T10:00:00.000Z"}

event: location
data: {…the same shape, with the rider's new position and ETA…}

: keepalive

event: status
data: {…status is now "PICKED_UP"…}

event: end
data: {"order_id":"…","status":"DELIVERED"}
`;

@ApiTags('tracking')
@ApiBearerAuth(BEARER_AUTH)
@Controller('orders')
export class TrackingController {
  constructor(private readonly tracking: TrackingService) {}

  @Get(':id/track')
  // Opening a stream is the only request; the messages that follow are not requests and are not counted.
  @RateLimit(LIMITS.trackStream)
  @AcceptQueryToken()
  @ApiParam({ name: 'id', description: 'Order id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'access_token',
    required: false,
    description:
      'The JWT, for clients that cannot send an Authorization header (a browser EventSource). `token` also works. ' +
      'A token in a URL can end up in logs and browser history, so prefer the header when you can.',
  })
  @ApiProduces('text/event-stream')
  @ApiOperation({
    summary: 'Follow an order live (Server-Sent Events)',
    description:
      'Keeps the connection open and pushes a message whenever something the customer can see changes: the order ' +
      'status, payment, the assigned rider, the rider’s position, and the ETA. Visible to the same people as ' +
      '`GET /api/orders/:id`; for anyone else, and for an unknown id, the answer is 404.\n\n' +
      'Every message carries the full state, never a delta. Event names: `snapshot` (first message), `status`, ' +
      '`rider_assigned`, `payment`, `location`, `eta` (the estimate changed on its own: time passing), and `end` ' +
      '(the order is DELIVERED or CANCELLED; the server then closes the stream). A line starting with `:` is a ' +
      'keepalive comment. Position and ETA messages come at most once a second.\n\n' +
      'After a dropped connection, just reconnect: the first message is a fresh `snapshot`. Nothing is replayed. ' +
      'A user may hold a limited number of streams open at once (429 `RATE_LIMITED`).',
  })
  @ApiOkResponse({
    description: 'An event stream',
    content: { 'text/event-stream': { schema: { type: 'string' }, example: STREAM_EXAMPLE } },
  })
  @ApiErrorResponses(401, 404, 429, 503)
  async track(
    @CurrentUser() user: AuthUser,
    @UuidParam({ name: 'id', notFound: 'Order not found' }) orderId: string,
    // Not passthrough: this handler writes the response itself and never returns.
    @Res() res: Response,
  ): Promise<void> {
    await this.tracking.open(user, orderId, res);
  }
}

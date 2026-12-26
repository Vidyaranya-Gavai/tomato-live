import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth.types.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { Role } from '../generated/prisma/enums.js';
import { LIMITS, RateLimit } from '../rate-limit/rate-limit.decorators.js';
import { type AskBody, askSchema, type DelaysQuery, delaysQuerySchema } from './support.schemas.js';
import { SupportService } from './support.service.js';

@ApiTags('support')
@ApiBearerAuth(BEARER_AUTH)
@Controller()
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Post('support/ask')
  // Answers a question and creates nothing, so 200 rather than 201.
  @HttpCode(200)
  @RateLimit(LIMITS.supportAsk)
  @ApiOperation({
    summary: 'Ask the support assistant about an order',
    description:
      'Answers questions such as "where is my order?" and "why is it late?" from real order data. A language model ' +
      'calls read-only tools (get_order_status, get_eta, get_rider_location, classify_delay, get_order_timeline, ' +
      'list_my_recent_orders) that only see orders the caller is a party to. Its answer is checked against the ' +
      'database before it is sent: one that claims a status the order has not reached is replaced by a template ' +
      'answer built from the same data, as is any answer when the model is unavailable or slow (`source: "fallback"`). ' +
      '`status`, `eta_seconds` and `delay` in the response are always copied from the database.\n\n' +
      'Body: `{"question": "Where is my order?", "order_id": "<uuid>"}`. `order_id` is optional: without it the ' +
      "caller's most recent order is used. `message` or `query` are accepted in place of `question`, `orderId` in " +
      'place of `order_id`. An order the caller cannot see is 404.',
  })
  @ApiOkResponse({ description: 'The answer, with the order facts it is based on' })
  @ApiErrorResponses(400, 401, 404, 429)
  ask(@CurrentUser() user: AuthUser, @Body({ schema: askSchema }) body: AskBody) {
    return this.support.ask(user, body);
  }

  @Get('admin/delays')
  @Roles(Role.ADMIN)
  @ApiOperation({
    summary: 'Delay reasons for active orders (ops)',
    description:
      'Active orders, oldest first up to `limit` (default 50, at most 200), each with a delay reason: ON_TIME, ' +
      'PAYMENT_PENDING, RESTAURANT_SLOW_ACCEPT, KITCHEN_PREP_DELAY, NO_RIDER_AVAILABLE, RIDER_OFFER_TIMEOUTS, ' +
      'RIDER_FAR_FROM_PICKUP, RIDER_OFFLINE or SLOW_IN_TRANSIT, with the evidence behind it. The classification is ' +
      'rule-based (no model), so it is repeatable. Late orders come first, the most overdue at the top, and `counts` ' +
      'totals each reason.',
  })
  @ApiOkResponse({ description: 'Delay report' })
  @ApiErrorResponses(400, 401, 403)
  delays(@Query({ schema: delaysQuerySchema }) query: DelaysQuery) {
    return this.support.delays(query);
  }
}

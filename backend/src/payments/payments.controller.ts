import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/auth.decorators.js';
import { SkipRateLimit } from '../rate-limit/rate-limit.decorators.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { type WebhookEvent, webhookEventSchema } from './payments.schemas.js';
import { PaymentsService, type WebhookResult } from './payments.service.js';
import { WebhookSignatureGuard } from './webhook-signature.guard.js';

@ApiTags('payments')
// The provider is authenticated by its signature and retries until it gets a 2xx, so a
// legitimate payment event must never be refused with a 429.
@SkipRateLimit()
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // Public: the provider has no bearer token. The HMAC signature is its credential.
  @Public()
  @UseGuards(WebhookSignatureGuard)
  @Post('webhook')
  // Acknowledges receipt; nothing is created for the caller, so 200 rather than 201.
  @HttpCode(200)
  @ApiOperation({
    summary: 'Payment provider webhook',
    description:
      'Called by the payment provider, not by clients. The `X-Signature` header is `t=<unix seconds>,v1=<hex>` where ' +
      '`v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. A bad signature is 401 `INVALID_SIGNATURE`; a genuine one older ' +
      'than the allowed window is 401 `WEBHOOK_TIMESTAMP_OUT_OF_RANGE` (replay protection). Processing is idempotent by event ' +
      '`id`: sending the same event again returns `{"status":"duplicate"}` and changes nothing. ' +
      '`payment.succeeded` marks the order PAID when `data.amount` equals the order total; the restaurant can then accept it. ' +
      'Events we cannot apply (unknown order, wrong amount, already paid, other types) are answered 200 `ignored` with a `reason`.',
  })
  @ApiHeader({ name: 'X-Signature', required: true, description: 't=<unix seconds>,v1=<hex HMAC-SHA256>' })
  @ApiOkResponse({
    description: 'Event received',
    schema: { example: { status: 'processed' }, properties: { status: { enum: ['processed', 'ignored', 'duplicate'] } } },
  })
  @ApiErrorResponses(400, 401)
  receive(@Body({ schema: webhookEventSchema }) event: WebhookEvent): Promise<WebhookResult> {
    return this.payments.handleEvent(event);
  }
}

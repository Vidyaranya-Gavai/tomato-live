import { Body, Controller, Post, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth.types.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { Role } from '../generated/prisma/enums.js';
import { IDEMPOTENCY_HEADER, IdempotencyKey, REPLAY_HEADER } from './idempotency.js';
import { type CreateOrderBody, createOrderSchema } from './orders.schemas.js';
import { OrdersService } from './orders.service.js';

@ApiTags('orders')
@ApiBearerAuth(BEARER_AUTH)
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post()
  @Roles(Role.CUSTOMER)
  @ApiOperation({
    summary: 'Place an order',
    description:
      'Safe to retry: send the same `Idempotency-Key` and the same body and you get the ' +
      'original order back (same `id`, header `Idempotent-Replayed: true`) instead of a second one. ' +
      'The same key with a different body is rejected with 422. Keys are private to the caller. ' +
      'The total is computed from the item prices; `status`, `rider_id` and similar fields in the body are ignored.',
  })
  @ApiHeader({ name: IDEMPOTENCY_HEADER, required: true, description: 'Any unique string up to 255 characters, e.g. a UUID' })
  @ApiCreatedResponse({ description: 'Order placed, or the stored result of the earlier identical request' })
  @ApiErrorResponses(400, 401, 403, 404, 422)
  async create(
    @CurrentUser() user: AuthUser,
    @IdempotencyKey() key: string,
    @Body({ schema: createOrderSchema }) body: CreateOrderBody,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.orders.createOrder(user.id, key, body);
    res.status(result.status);
    if (result.replayed) res.setHeader(REPLAY_HEADER, 'true');
    return result.body;
  }
}

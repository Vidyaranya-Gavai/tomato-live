import { Body, Controller, Get, HttpCode, Post, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth.types.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { UuidParam } from '../common/validation/uuid-param.decorator.js';
import { Role } from '../generated/prisma/enums.js';
import { IDEMPOTENCY_HEADER, IdempotencyKey, REPLAY_HEADER } from './idempotency.js';
import { OrderLifecycleService } from './order-lifecycle.service.js';
import {
  type ChangeStatusBody,
  changeStatusSchema,
  type CreateOrderBody,
  createOrderSchema,
} from './orders.schemas.js';
import { OrdersService } from './orders.service.js';

const orderId = () => UuidParam({ name: 'id', notFound: 'Order not found' });
const idParam = () => ApiParam({ name: 'id', description: 'Order id', schema: { type: 'string', format: 'uuid' } });

@ApiTags('orders')
@ApiBearerAuth(BEARER_AUTH)
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly lifecycle: OrderLifecycleService,
  ) {}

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

  @Get(':id')
  @idParam()
  @ApiOperation({
    summary: 'Get an order',
    description:
      'Visible to its customer, its restaurant, its assigned rider and admins. ' +
      'For anyone else, and for an id that is not a UUID, the answer is 404.',
  })
  @ApiOkResponse({ description: 'The order' })
  @ApiErrorResponses(401, 404)
  get(@CurrentUser() user: AuthUser, @orderId() id: string) {
    return this.lifecycle.getOrder(user, id);
  }

  @Post(':id/status')
  // Changes an existing order and creates nothing, so 200 rather than 201.
  @HttpCode(200)
  @idParam()
  @ApiOperation({
    summary: 'Move an order to a new status',
    description:
      'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, or CANCELLED from PLACED, ACCEPTED or READY. ' +
      'Who may do what: the restaurant accepts and readies (accepting needs payment), the assigned rider picks up and ' +
      'delivers, the customer may cancel only while PLACED, the restaurant until READY, and only an admin once READY. ' +
      'A move that is not in the diagram is 409 `INVALID_TRANSITION` and lists the `allowed` next states.',
  })
  @ApiOkResponse({ description: 'The updated order' })
  @ApiErrorResponses(400, 401, 403, 404, 409)
  changeStatus(
    @CurrentUser() user: AuthUser,
    @orderId() id: string,
    @Body({ schema: changeStatusSchema }) body: ChangeStatusBody,
  ) {
    return this.lifecycle.changeStatus(user, id, body);
  }
}

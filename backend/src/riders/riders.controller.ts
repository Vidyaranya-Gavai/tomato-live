import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app.exception.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { UuidParam } from '../common/validation/uuid-param.decorator.js';
import { type OfferJson, OffersService } from '../dispatch/offers.service.js';
import { Role } from '../generated/prisma/enums.js';
import { LocationService } from '../location/location.service.js';
import type { OrderJson } from '../orders/order.mapper.js';
import { LIMITS, RateLimit } from '../rate-limit/rate-limit.decorators.js';
import { type LocationPingBody, locationPingSchema, toPing } from './location.schemas.js';

const RIDER_ID = {
  name: 'id',
  description: 'Rider id (your own user id)',
  schema: { type: 'string', format: 'uuid' },
} as const;
const OFFER_ID = { name: 'offerId', description: 'Offer id', schema: { type: 'string', format: 'uuid' } } as const;

// A rider acts only for themselves: someone else's id in the path is refused outright.
function onlyOwn(user: AuthUser, riderId: string, what: string): void {
  if (user.id !== riderId) throw new AppException('FORBIDDEN', `You can only ${what}`);
}

@ApiTags('riders')
@ApiBearerAuth(BEARER_AUTH)
@Controller('riders')
export class RidersController {
  constructor(
    private readonly location: LocationService,
    private readonly offers: OffersService,
  ) {}

  @Post(':id/location')
  @Roles(Role.RIDER)
  // Its own limit, so frequent pings never use up the rider's global request budget.
  @RateLimit(LIMITS.riderLocation)
  // Nothing to return: the rider only needs to know it was received.
  @HttpCode(204)
  @ApiParam(RIDER_ID)
  @ApiOperation({
    summary: 'Report the rider’s position',
    description:
      'Sent about every 5 seconds. A rider silent for 60 seconds is treated as offline and gets no new offers; ' +
      'the next ping brings them back. Only the rider can report their own position. ' +
      'A ping older than the last one stored (`recorded_at`) is ignored, still with 204, so a delayed packet cannot ' +
      'move the rider backwards. Accepts `lat`/`lng` (also `latitude`, `lon`, `longitude`).',
  })
  @ApiNoContentResponse({ description: 'Received' })
  @ApiErrorResponses(400, 401, 403, 404, 429)
  async reportLocation(
    @CurrentUser() user: AuthUser,
    @UuidParam({ name: 'id', notFound: 'Rider not found' }) riderId: string,
    @Body({ schema: locationPingSchema }) body: LocationPingBody,
  ): Promise<void> {
    onlyOwn(user, riderId, 'report your own location');
    await this.location.recordPing(riderId, toPing(body, Date.now()));
  }

  @Get(':id/offers')
  @Roles(Role.RIDER)
  // Riders poll this. Its own counter, so polling never starves the accept call of its budget.
  @RateLimit(LIMITS.riderOffers)
  @ApiParam(RIDER_ID)
  @ApiOperation({
    summary: 'Offers waiting for the rider’s answer',
    description:
      'Pending offers still inside their 30 second window, oldest first. `offer_id` and `order_id` identify the offer; ' +
      'the rest is what a rider needs to decide. An offer disappears once it is accepted, rejected or runs out.',
  })
  @ApiOkResponse({
    description: 'The rider’s open offers (an empty list when there are none)',
    schema: {
      type: 'object',
      required: ['offers'],
      properties: {
        offers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              offer_id: { type: 'string', format: 'uuid' },
              order_id: { type: 'string', format: 'uuid' },
              expires_at: { type: 'string', format: 'date-time' },
              seconds_left: { type: 'number', example: 24.6 },
              pickup: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
              dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
              total: { type: 'number', example: 240 },
            },
          },
        },
      },
    },
  })
  @ApiErrorResponses(401, 403, 404, 429)
  async listOffers(
    @CurrentUser() user: AuthUser,
    @UuidParam({ name: 'id', notFound: 'Rider not found' }) riderId: string,
  ): Promise<{ offers: OfferJson[] }> {
    onlyOwn(user, riderId, 'see your own offers');
    return { offers: await this.offers.listPending(riderId) };
  }

  @Post(':id/offers/:offerId/accept')
  @Roles(Role.RIDER)
  @HttpCode(200)
  @ApiParam(RIDER_ID)
  @ApiParam(OFFER_ID)
  @ApiOperation({
    summary: 'Accept an offer',
    description:
      'Takes the order. The window is 30 seconds from the offer, checked against the database clock when the request is ' +
      'handled: an answer after it is refused with 409 `OFFER_EXPIRED`, even if the timeout has not run yet, and the order ' +
      'goes to the next rider. Accepting an offer you already accepted returns the same order again, so it is safe to ' +
      'retry after a lost response. 409 `OFFER_NOT_PENDING` if the offer was rejected, expired earlier or its order was cancelled.',
  })
  @ApiOkResponse({ description: 'The order, now carrying `rider_id`' })
  @ApiErrorResponses(401, 403, 404, 409, 429)
  accept(
    @CurrentUser() user: AuthUser,
    @UuidParam({ name: 'id', notFound: 'Rider not found' }) riderId: string,
    @UuidParam({ name: 'offerId', notFound: 'Offer not found' }) offerId: string,
  ): Promise<OrderJson> {
    onlyOwn(user, riderId, 'accept your own offers');
    return this.offers.accept(riderId, offerId);
  }

  @Post(':id/offers/:offerId/reject')
  @Roles(Role.RIDER)
  @HttpCode(204)
  @ApiParam(RIDER_ID)
  @ApiParam(OFFER_ID)
  @ApiOperation({
    summary: 'Turn an offer down',
    description:
      'Gives the slot back and sends the order to the next rider at once, without waiting out the 30 seconds. ' +
      'You are never offered the same order again. Repeating it is harmless. 409 `OFFER_EXPIRED` if the window had already ' +
      'passed, and 409 `OFFER_NOT_PENDING` if you had accepted it.',
  })
  @ApiNoContentResponse({ description: 'Rejected' })
  @ApiErrorResponses(401, 403, 404, 409, 429)
  async reject(
    @CurrentUser() user: AuthUser,
    @UuidParam({ name: 'id', notFound: 'Rider not found' }) riderId: string,
    @UuidParam({ name: 'offerId', notFound: 'Offer not found' }) offerId: string,
  ): Promise<void> {
    onlyOwn(user, riderId, 'answer your own offers');
    await this.offers.reject(riderId, offerId);
  }
}

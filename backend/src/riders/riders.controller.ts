import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles } from '../auth/auth.decorators.js';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app.exception.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { UuidParam } from '../common/validation/uuid-param.decorator.js';
import { Role } from '../generated/prisma/enums.js';
import { LocationService } from '../location/location.service.js';
import { LIMITS, RateLimit } from '../rate-limit/rate-limit.decorators.js';
import { type LocationPingBody, locationPingSchema, toPing } from './location.schemas.js';

@ApiTags('riders')
@ApiBearerAuth(BEARER_AUTH)
@Controller('riders')
export class RidersController {
  constructor(private readonly location: LocationService) {}

  @Post(':id/location')
  @Roles(Role.RIDER)
  // Its own limit, so frequent pings never use up the rider's global request budget.
  @RateLimit(LIMITS.riderLocation)
  // Nothing to return: the rider only needs to know it was received.
  @HttpCode(204)
  @ApiParam({ name: 'id', description: 'Rider id (your own user id)', schema: { type: 'string', format: 'uuid' } })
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
    if (user.id !== riderId) {
      throw new AppException('FORBIDDEN', 'You can only report your own location');
    }
    await this.location.recordPing(riderId, toPing(body, Date.now()));
  }
}

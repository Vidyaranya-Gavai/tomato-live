import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/auth.decorators.js';
import { LIMITS, RateLimit } from '../rate-limit/rate-limit.decorators.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { type CreateActorsBody, createActorsSchema } from './eval.schemas.js';
import { EvalEnabledGuard } from './eval-enabled.guard.js';
import { EvalService } from './eval.service.js';

@ApiTags('eval')
@Controller('eval')
export class EvalController {
  constructor(private readonly evalService: EvalService) {}

  // Public on purpose: the automated tests call it before they have any credentials.
  @Public()
  @RateLimit(LIMITS.evalActors)
  @UseGuards(EvalEnabledGuard)
  @Post('actors')
  @ApiOperation({
    summary: 'Test hook: create riders, restaurants and customers with ready-made tokens',
    description:
      'Only available when EVAL_ENDPOINTS_ENABLED=true; otherwise it answers 404. ' +
      'Actors are placed within 2 km of `near`. Riders start ONLINE at their position with the given capacity. ' +
      'A restaurant `id` is the restaurant itself (use it as `restaurant_id` on an order); its token belongs to its owner. ' +
      'These accounts have no password: sign in with the returned token as `Authorization: Bearer <token>`.',
  })
  @ApiCreatedResponse({
    description: 'The new actors',
    schema: {
      example: {
        riders: [{ id: '…', token: '…', capacity: 2 }],
        restaurants: [{ id: '…', token: '…' }],
        customers: [{ id: '…', token: '…' }],
      },
    },
  })
  @ApiErrorResponses(400, 404, 429)
  createActors(@Body({ schema: createActorsSchema }) body: CreateActorsBody) {
    return this.evalService.createActors(body);
  }
}

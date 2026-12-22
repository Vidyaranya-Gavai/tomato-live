import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { LIMITS, RateLimit } from '../rate-limit/rate-limit.decorators.js';
import { BEARER_AUTH } from '../common/swagger/setup-swagger.js';
import { CurrentUser, Public } from './auth.decorators.js';
import { loginSchema, type LoginBody, registerSchema, type RegisterBody } from './auth.schemas.js';
import { AuthService } from './auth.service.js';
import type { AuthUser } from './auth.types.js';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @RateLimit(LIMITS.register)
  @Post('register')
  @ApiOperation({
    summary: 'Create an account',
    description:
      'Roles: CUSTOMER, RIDER, RESTAURANT (a restaurant also needs its `restaurant` details). ' +
      'Admins cannot self-register. Returns a token, so the caller is signed in straight away.',
  })
  @ApiCreatedResponse({ description: 'Account created' })
  @ApiErrorResponses(400, 409, 429)
  register(@Body({ schema: registerSchema }) body: RegisterBody) {
    return this.auth.register(body);
  }

  @Public()
  @RateLimit(LIMITS.login)
  @Post('login')
  // Signing in creates nothing, so 200 rather than 201.
  @HttpCode(200)
  @ApiOperation({ summary: 'Sign in with email and password' })
  @ApiOkResponse({ description: 'Signed in' })
  @ApiErrorResponses(400, 401, 429)
  login(@Body({ schema: loginSchema }) body: LoginBody) {
    return this.auth.login(body);
  }

  @Get('me')
  @ApiBearerAuth(BEARER_AUTH)
  @ApiOperation({ summary: 'The signed-in account' })
  @ApiOkResponse({ description: 'The caller\'s profile' })
  @ApiErrorResponses(401)
  me(@CurrentUser() user: AuthUser) {
    return this.auth.getProfile(user.id);
  }
}

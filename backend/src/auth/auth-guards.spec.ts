import { Controller, Get, Global, type INestApplication, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CommonModule } from '../common/common.module.js';
import { PrismaService } from '../db/prisma.service.js';
import { Role } from '../generated/prisma/enums.js';
import { AcceptQueryToken, CurrentUser, Public, Roles } from './auth.decorators.js';
import { AuthModule } from './auth.module.js';
import type { AuthUser } from './auth.types.js';
import { TokenService } from './token.service.js';

const SECRET = 'a-test-secret-that-is-long-enough-123';
const USER_ID = '3f2b8c1e-7a44-4a06-9d0e-5b9f3c1d2a10';

@Controller('probe')
class ProbeController {
  @Public()
  @Get('open')
  open() {
    return { open: true };
  }

  @Get('any')
  any(@CurrentUser() user: AuthUser) {
    return user;
  }

  // Like the live tracking stream: opened by a browser that cannot set headers.
  @AcceptQueryToken()
  @Get('stream')
  stream(@CurrentUser() user: AuthUser) {
    return user;
  }

  @Roles(Role.ADMIN)
  @Get('admin')
  admin() {
    return { admin: true };
  }

  @Roles(Role.RIDER, Role.RESTAURANT)
  @Get('staff')
  staff() {
    return { staff: true };
  }

  // A coding mistake the guard must fail closed on.
  @Public()
  @Roles(Role.ADMIN)
  @Get('public-but-admin')
  publicButAdmin() {
    return { leaked: true };
  }
}

// AuthModule needs a PrismaService; these tests never touch the database.
@Global()
@Module({ providers: [{ provide: PrismaService, useValue: {} }], exports: [PrismaService] })
class FakeDbModule {}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('auth guards', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let tokens: TokenService;
  let jwt: JwtService;

  const tokenFor = async (role: Role) => (await tokens.issue({ id: USER_ID, role })).accessToken;
  const get = (path: string, token?: string) => {
    const req = http.get(path);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_SECRET: SECRET, JWT_EXPIRES_IN: '1d' })],
        }),
        FakeDbModule,
        CommonModule,
        AuthModule,
      ],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    await app.init();
    http = request(app.getHttpServer());
    tokens = moduleRef.get(TokenService);
    jwt = moduleRef.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('authentication', () => {
    it('lets a @Public route through with no token', async () => {
      await get('/probe/open').expect(200);
    });

    it('locks every other route by default', async () => {
      const res = await get('/probe/any').expect(401);
      expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Missing bearer token' });
      expect(res.headers['www-authenticate']).toBe('Bearer');
    });

    it('accepts a valid token and exposes the caller as { id, role }', async () => {
      const res = await get('/probe/any', await tokenFor(Role.CUSTOMER)).expect(200);
      expect(res.body).toEqual({ id: USER_ID, role: 'CUSTOMER' });
    });

    it('accepts the scheme in any letter case', async () => {
      const token = await tokenFor(Role.CUSTOMER);
      await http.get('/probe/any').set('Authorization', `bearer ${token}`).expect(200);
    });

    it('rejects a non-bearer scheme', async () => {
      await http.get('/probe/any').set('Authorization', 'Basic dXNlcjpwYXNz').expect(401);
    });

    it('rejects garbage', async () => {
      const res = await get('/probe/any', 'not.a.jwt').expect(401);
      expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Invalid token' });
      expect(res.headers['www-authenticate']).toContain('invalid_token');
    });

    it('rejects an expired token and says so', async () => {
      const expired = await jwt.signAsync({ sub: USER_ID, role: 'CUSTOMER' }, { expiresIn: -10 });
      const res = await get('/probe/any', expired).expect(401);
      expect(res.body.error.message).toBe('Token has expired');
    });

    it('rejects a token signed with another secret', async () => {
      const forged = await jwt.signAsync({ sub: USER_ID, role: 'ADMIN' }, { secret: 'attacker-secret-attacker-secret-1' });
      await get('/probe/any', forged).expect(401);
    });

    it('rejects an unsigned alg:none token that claims to be admin', async () => {
      const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: USER_ID, role: 'ADMIN' })}.`;
      await get('/probe/admin', none).expect(401);
    });

    it('rejects a token with a valid signature but unexpected claims', async () => {
      const badRole = await jwt.signAsync({ sub: USER_ID, role: 'SUPERUSER' });
      const badSub = await jwt.signAsync({ sub: 'not-a-uuid', role: 'CUSTOMER' });
      await get('/probe/any', badRole).expect(401);
      await get('/probe/any', badSub).expect(401);
    });
  });

  describe('a token in the query string', () => {
    it('is accepted on a route marked @AcceptQueryToken(), under either name', async () => {
      const token = await tokenFor(Role.CUSTOMER);
      for (const name of ['access_token', 'token']) {
        const res = await http.get('/probe/stream').query({ [name]: token }).expect(200);
        expect(res.body).toEqual({ id: USER_ID, role: 'CUSTOMER' });
      }
    });

    it('is NOT accepted anywhere else: the opt-in is per route', async () => {
      const token = await tokenFor(Role.CUSTOMER);
      await http.get('/probe/any').query({ access_token: token }).expect(401);
      await http.get('/probe/admin').query({ access_token: await tokenFor(Role.ADMIN) }).expect(401);
    });

    it('is checked as strictly as a header: a bad one is refused with the same error', async () => {
      const res = await http.get('/probe/stream').query({ access_token: 'not.a.jwt' }).expect(401);
      expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Invalid token' });
      const forged = await jwt.signAsync({ sub: USER_ID, role: 'ADMIN' }, { secret: 'attacker-secret-attacker-secret-1' });
      await http.get('/probe/stream').query({ token: forged }).expect(401);
    });

    it('loses to the header when both are sent', async () => {
      const good = await tokenFor(Role.CUSTOMER);
      await http.get('/probe/stream').set('Authorization', `Bearer ${good}`).query({ access_token: 'not.a.jwt' }).expect(200);
      await http.get('/probe/stream').set('Authorization', 'Bearer not.a.jwt').query({ access_token: good }).expect(401);
    });

    it('ignores anything but a plain string: repeated or nested values are not guessed at', async () => {
      const token = await tokenFor(Role.CUSTOMER);
      await http.get(`/probe/stream?access_token=${token}&access_token=${token}`).expect(401);
      await http.get(`/probe/stream?access_token[a]=${token}`).expect(401);
      await http.get('/probe/stream?access_token=').expect(401);
    });

    it('still says what is missing when there is no token at all', async () => {
      const res = await http.get('/probe/stream').expect(401);
      expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Missing bearer token' });
    });
  });

  describe('roles', () => {
    it('allows a route with @Roles for a matching role', async () => {
      await get('/probe/admin', await tokenFor(Role.ADMIN)).expect(200);
      await get('/probe/staff', await tokenFor(Role.RIDER)).expect(200);
      await get('/probe/staff', await tokenFor(Role.RESTAURANT)).expect(200);
    });

    it('answers 403 FORBIDDEN, not 401, for a signed-in user with the wrong role', async () => {
      const res = await get('/probe/admin', await tokenFor(Role.CUSTOMER)).expect(403);
      expect(res.body.error).toMatchObject({
        code: 'FORBIDDEN',
        details: { required_roles: ['ADMIN'] },
      });
      await get('/probe/staff', await tokenFor(Role.CUSTOMER)).expect(403);
    });

    it('checks the token before the role: no token is 401 even on an admin route', async () => {
      await get('/probe/admin').expect(401);
    });

    it('fails closed when a route is both @Public and role-restricted', async () => {
      await get('/probe/public-but-admin').expect(403);
    });
  });
});

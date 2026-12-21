import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../db/prisma.service.js';
import { PasswordService } from './password.service.js';

// Creates the first admin when ADMIN_EMAIL and ADMIN_PASSWORD are set and no user
// has that email yet. It never changes an existing account, so rotating the env
// password later does not silently reset a live admin's password.
@Injectable()
export class AdminSeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AdminSeedService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const email = this.config.get('ADMIN_EMAIL', { infer: true });
    const password = this.config.get('ADMIN_PASSWORD', { infer: true });
    if (!email || !password) return;

    try {
      const normalised = email.trim().toLowerCase();
      const existing = await this.prisma.user.findUnique({ where: { email: normalised } });
      if (existing) return;

      await this.prisma.user.create({
        data: { role: 'ADMIN', name: 'Admin', email: normalised, passwordHash: await this.passwords.hash(password) },
      });
      this.logger.log(`Created admin account ${normalised}`);
    } catch (error) {
      // A database that is still starting must not stop the app from booting.
      this.logger.warn(`Could not seed the admin account: ${error instanceof Error ? error.message : error}`);
    }
  }
}

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { envSchema } from './env.schema.js';

// Validates the environment once at boot and makes ConfigService available
// everywhere. An invalid or missing variable stops the app before it listens.
//
// Inject it typed:  constructor(private readonly config: ConfigService<Env, true>)
//                   this.config.get('PORT', { infer: true })
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validationSchema: envSchema,
    }),
  ],
})
export class AppConfigModule {}

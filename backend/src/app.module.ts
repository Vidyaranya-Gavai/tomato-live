import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { CommonModule } from './common/common.module.js';
import { AppConfigModule } from './config/app-config.module.js';

@Module({
  imports: [AppConfigModule, CommonModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}

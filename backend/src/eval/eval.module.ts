import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { LocationModule } from '../location/location.module.js';
import { EvalController } from './eval.controller.js';
import { EvalService } from './eval.service.js';

@Module({
  imports: [AuthModule, LocationModule],
  controllers: [EvalController],
  providers: [EvalService],
})
export class EvalModule {}

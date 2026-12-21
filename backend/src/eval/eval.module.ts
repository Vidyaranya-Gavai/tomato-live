import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EvalController } from './eval.controller.js';
import { EvalService } from './eval.service.js';

@Module({
  imports: [AuthModule],
  controllers: [EvalController],
  providers: [EvalService],
})
export class EvalModule {}

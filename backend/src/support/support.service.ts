import Anthropic from '@anthropic-ai/sdk';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthUser } from '../auth/auth.types.js';
import { AppException } from '../common/errors/app.exception.js';
import type { Env } from '../config/env.schema.js';
import type { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';
import { DELAY_REASONS, type DelayReason, type Stage } from './delay-classifier.js';
import { fallbackAnswer } from './fallback-answer.js';
import { ungroundedClaims } from './grounding.js';
import { type OrderFacts, OrderFactsService } from './order-facts.service.js';
import { AssistantStopped, SupportAssistant } from './support-assistant.js';
import type { AskBody, DelaysQuery } from './support.schemas.js';
import { SupportToolbox } from './support-tools.js';

// What POST /api/support/ask returns. `answer` is the only text a model may have written. Every other field
// is copied from the database, so a client (or a test) can check the answer against them.
export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  status: OrderStatus | null;
  payment_status: PaymentStatus | null;
  eta_seconds: number | null;
  delay: { reason: DelayReason; is_delayed: boolean; evidence: string[] } | null;
  tools_used: string[];
  // llm: the model wrote the answer from tool results and it passed the grounding check.
  // fallback: the template wrote it from the same data (see fallback_reason).
  source: 'llm' | 'fallback';
  fallback_reason?: string;
}

export interface DelayReport {
  generated_at: string;
  counts: Record<DelayReason, number>;
  orders: {
    order_id: string;
    status: OrderStatus;
    restaurant: string;
    reason: DelayReason;
    is_delayed: boolean;
    stage: Stage | null;
    overrun_seconds: number;
    evidence: string[];
    eta_seconds: number | null;
    age_seconds: number;
  }[];
}

@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);
  private readonly assistant: SupportAssistant | null;
  private readonly timeoutMs: number;

  constructor(
    private readonly facts: OrderFactsService,
    config: ConfigService<Env, true>,
  ) {
    const apiKey = config.get('ANTHROPIC_API_KEY', { infer: true });
    this.timeoutMs = config.get('SUPPORT_TIMEOUT_MS', { infer: true });
    this.assistant = apiKey
      ? new SupportAssistant(new Anthropic({ apiKey, maxRetries: 1 }), config.get('SUPPORT_MODEL', { infer: true }))
      : null;
    if (!this.assistant) this.logger.warn('ANTHROPIC_API_KEY is not set: support answers come from the template only');
  }

  async ask(user: AuthUser, body: AskBody): Promise<SupportAnswer> {
    // The order the question is about: the one named, or the caller's latest (an active one first).
    let order: OrderFacts | null = null;
    if (body.order_id) {
      order = await this.facts.forUser(user, body.order_id);
      if (!order) throw new AppException('NOT_FOUND', 'Order not found');
    } else {
      const [latestId] = (await this.facts.recentIds(user, 1, true)).concat(await this.facts.recentIds(user, 1));
      order = latestId ? await this.facts.forUser(user, latestId) : null;
    }

    if (!this.assistant) return this.reply(fallbackAnswer(body.question, order), order, [], 'fallback', 'llm_not_configured');

    const toolbox = new SupportToolbox(user, this.facts, order ?? undefined);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const reply = await this.assistant.answer(this.prompt(user, body, order), toolbox, abort.signal);

      // The order the answer talks about: the one asked about, else the first one the model looked up.
      const subjectId = body.order_id ?? toolbox.ordersRead[0] ?? order?.id ?? null;
      const subject = subjectId ? toolbox.seen(subjectId) : null;
      if (subject && !toolbox.ordersRead.includes(subject.id)) {
        // It answered about an order without reading it in this conversation: nothing grounds that answer.
        return this.fall(body, subject, toolbox, 'answer_without_lookup', reply.text);
      }
      const wrong = ungroundedClaims(reply.text, subject);
      if (wrong.length > 0) return this.fall(body, subject, toolbox, `ungrounded_claim:${wrong.join(',')}`, reply.text);

      return this.reply(reply.text, subject, toolbox.toolsUsed, 'llm');
    } catch (error) {
      const reason =
        error instanceof AssistantStopped
          ? error.reason
          : abort.signal.aborted
            ? 'timeout'
            : error instanceof Anthropic.APIError
              ? `provider_error:${error.status ?? 'network'}`
              : 'provider_error';
      if (!(error instanceof AssistantStopped)) {
        this.logger.warn(`Support model call failed (${reason}): ${error instanceof Error ? error.message : String(error)}`);
      }
      return this.fall(body, order, toolbox, reason);
    } finally {
      clearTimeout(timer);
    }
  }

  // Ops view: active orders with their delay reason, the late ones first.
  async delays(query: DelaysQuery): Promise<DelayReport> {
    const facts = await this.facts.many(await this.facts.activeIds(query.limit));
    const counts = Object.fromEntries(DELAY_REASONS.map((reason) => [reason, 0])) as Record<DelayReason, number>;
    const now = Date.now();
    const orders = facts.map((f) => {
      counts[f.delay.reason] += 1;
      return {
        order_id: f.id,
        status: f.status,
        restaurant: f.restaurant_name,
        reason: f.delay.reason,
        is_delayed: f.delay.is_delayed,
        stage: f.delay.stage,
        overrun_seconds: f.delay.overrun_seconds,
        evidence: f.delay.evidence,
        eta_seconds: f.tracking.eta_seconds,
        age_seconds: Math.round((now - Date.parse(f.created_at)) / 1000),
      };
    });
    orders.sort((a, b) => Number(b.is_delayed) - Number(a.is_delayed) || b.overrun_seconds - a.overrun_seconds);
    return { generated_at: new Date(now).toISOString(), counts, orders };
  }

  private prompt(user: AuthUser, body: AskBody, order: OrderFacts | null): string {
    const about = body.order_id
      ? `The customer is asking about order ${body.order_id}.`
      : order
        ? `No order id was given. The caller's most recent order is ${order.id}.`
        : 'No order id was given, and this account has no orders.';
    return `Caller: a ${user.role.toLowerCase()} account.\n${about}\n\n<question>\n${body.question}\n</question>`;
  }

  private fall(body: AskBody, order: OrderFacts | null, toolbox: SupportToolbox, reason: string, rejected?: string): SupportAnswer {
    if (rejected) this.logger.warn(`Support answer replaced by the template (${reason}): ${JSON.stringify(rejected)}`);
    return this.reply(fallbackAnswer(body.question, order), order, toolbox.toolsUsed, 'fallback', reason);
  }

  private reply(
    answer: string,
    f: OrderFacts | null,
    toolsUsed: string[],
    source: SupportAnswer['source'],
    fallbackReason?: string,
  ): SupportAnswer {
    return {
      answer,
      order_id: f?.id ?? null,
      status: f?.status ?? null,
      payment_status: f?.payment_status ?? null,
      eta_seconds: f?.tracking.eta_seconds ?? null,
      delay: f ? { reason: f.delay.reason, is_delayed: f.delay.is_delayed, evidence: f.delay.evidence } : null,
      tools_used: [...toolsUsed],
      source,
      ...(fallbackReason && { fallback_reason: fallbackReason }),
    };
  }
}

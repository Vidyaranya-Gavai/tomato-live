import type Anthropic from '@anthropic-ai/sdk';
import { factsFor } from '../../test/support/order-facts.fixture.js';
import type { AuthUser } from '../auth/auth.types.js';
import type { OrderFacts, OrderFactsService } from './order-facts.service.js';
import { AssistantStopped, SupportAssistant } from './support-assistant.js';
import { SUPPORT_TOOLS, SupportToolbox } from './support-tools.js';

const CUSTOMER: AuthUser = { id: 'c0000000-0000-4000-8000-000000000001', role: 'CUSTOMER' };
const MINE = factsFor('PICKED_UP', { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
const NOT_MINE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// Stands in for OrderFactsService: the caller can see MINE and nothing else.
function factsService(orders: OrderFacts[] = [MINE]) {
  return {
    forUser: vi.fn(async (_user: AuthUser, id: string) => orders.find((o) => o.id === id) ?? null),
    recentIds: vi.fn(async () => orders.map((o) => o.id)),
  };
}
const asService = (fake: ReturnType<typeof factsService>) => fake as unknown as OrderFactsService;

describe('SupportToolbox', () => {
  it('reads an order the caller can see, once, however many tools ask', async () => {
    const fake = factsService();
    const toolbox = new SupportToolbox(CUSTOMER, asService(fake));

    const status = await toolbox.run('get_order_status', { order_id: MINE.id });
    const eta = await toolbox.run('get_eta', { order_id: MINE.id.toUpperCase() });

    expect(status.isError).toBe(false);
    expect(JSON.parse(status.content)).toMatchObject({ order_id: MINE.id, status: 'PICKED_UP', rider_assigned: true });
    expect(JSON.parse(eta.content)).toMatchObject({ eta_seconds: 720, eta_minutes: 12, phase: 'out_for_delivery' });
    expect(fake.forUser).toHaveBeenCalledTimes(1);
    expect(toolbox.ordersRead).toEqual([MINE.id]);
    expect(toolbox.toolsUsed).toEqual(['get_order_status', 'get_eta']);
  });

  it("answers not found for someone else's order, and records no read", async () => {
    const toolbox = new SupportToolbox(CUSTOMER, asService(factsService()));
    const outcome = await toolbox.run('classify_delay', { order_id: NOT_MINE });
    expect(outcome).toEqual({ content: JSON.stringify({ error: 'Order not found for this customer' }), isError: true });
    expect(toolbox.ordersRead).toEqual([]);
  });

  it('rejects an id that is not a UUID without querying', async () => {
    const fake = factsService();
    const toolbox = new SupportToolbox(CUSTOMER, asService(fake));
    expect((await toolbox.run('get_eta', { order_id: "1' OR '1'='1" })).isError).toBe(true);
    expect((await toolbox.run('get_eta', {})).isError).toBe(true);
    expect(fake.forUser).not.toHaveBeenCalled();
  });

  it('tells the model the data is unavailable when the database fails', async () => {
    const fake = factsService();
    fake.forUser.mockRejectedValueOnce(new Error('connection reset'));
    const outcome = await new SupportToolbox(CUSTOMER, asService(fake)).run('get_order_status', { order_id: MINE.id });
    expect(outcome.isError).toBe(true);
    expect(outcome.content).toContain('could not be read');
  });

  it("lists the caller's recent orders", async () => {
    const outcome = await new SupportToolbox(CUSTOMER, asService(factsService())).run('list_my_recent_orders', {});
    expect(JSON.parse(outcome.content)).toEqual({
      orders: [{ order_id: MINE.id, status: 'PICKED_UP', restaurant: 'Spice Route', created_at: MINE.created_at }],
    });
  });

  it('does not count a preloaded order as read by the model', () => {
    const toolbox = new SupportToolbox(CUSTOMER, asService(factsService()), MINE);
    expect(toolbox.seen(MINE.id)).toBe(MINE);
    expect(toolbox.ordersRead).toEqual([]);
  });

  it('declares every tool strict, with the order id required', () => {
    for (const tool of SUPPORT_TOOLS) {
      expect(tool.strict).toBe(true);
      if (tool.name !== 'list_my_recent_orders') expect(tool.input_schema.required).toEqual(['order_id']);
    }
  });
});

// A scripted model: each call returns the next response and records what it was sent.
function fakeClient(responses: Partial<Anthropic.Beta.BetaMessage>[]) {
  const sent: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const create = vi.fn(async (params: Anthropic.Beta.MessageCreateParamsNonStreaming) => {
    // The loop keeps appending to the same array, so keep a copy of what this call saw.
    sent.push({ ...params, messages: [...params.messages] });
    const next = responses.shift();
    if (!next) throw new Error('no more scripted responses');
    return { model: 'claude-sonnet-5-6', ...next };
  });
  return { client: { beta: { messages: { create } } } as unknown as Anthropic, create, sent };
}

const toolUse = (id: string, name: string, input: object) => ({ type: 'tool_use' as const, id, name, input });
const text = (value: string) => ({ type: 'text' as const, text: value });

describe('SupportAssistant', () => {
  const signal = new AbortController().signal;

  it('runs the tools the model asks for and returns its final answer', async () => {
    const { client, sent } = fakeClient([
      {
        stop_reason: 'tool_use',
        content: [
          toolUse('t1', 'get_order_status', { order_id: MINE.id }),
          toolUse('t2', 'get_eta', { order_id: MINE.id }),
        ] as Anthropic.Beta.BetaContentBlock[],
      },
      { stop_reason: 'end_turn', content: [text('Your rider has your order and should reach you in about 12 minutes.')] as Anthropic.Beta.BetaContentBlock[] },
    ]);
    const toolbox = new SupportToolbox(CUSTOMER, asService(factsService()));

    const reply = await new SupportAssistant(client, 'claude-sonnet-5-6').answer('where is my order?', toolbox, signal);

    expect(reply.text).toBe('Your rider has your order and should reach you in about 12 minutes.');
    expect(toolbox.toolsUsed).toEqual(['get_order_status', 'get_eta']);
    expect(sent).toHaveLength(2);

    // The request settings that matter: the model, low effort, refusal fallback, caching.
    expect(sent[0]).toMatchObject({
      model: 'claude-sonnet-5-6',
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      cache_control: { type: 'ephemeral' },
    });
    expect(sent[0]).not.toHaveProperty('thinking');

    // Second call: the assistant turn unchanged, then both results in one user message.
    const [, assistantTurn, results] = sent[1].messages;
    expect(assistantTurn.role).toBe('assistant');
    expect(results.role).toBe('user');
    expect(results.content).toHaveLength(2);
    expect(results.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 't1', is_error: false },
      { type: 'tool_result', tool_use_id: 't2', is_error: false },
    ]);
  });

  it('passes tool errors back to the model as errors', async () => {
    const { client, sent } = fakeClient([
      { stop_reason: 'tool_use', content: [toolUse('t1', 'get_order_status', { order_id: NOT_MINE })] as Anthropic.Beta.BetaContentBlock[] },
      { stop_reason: 'end_turn', content: [text('I could not find that order.')] as Anthropic.Beta.BetaContentBlock[] },
    ]);
    await new SupportAssistant(client, 'm').answer('q', new SupportToolbox(CUSTOMER, asService(factsService())), signal);
    expect(sent[1].messages[2].content).toMatchObject([{ type: 'tool_result', is_error: true }]);
  });

  it.each(['refusal', 'max_tokens', 'schema_enforcement_failed'])('stops on %s without running anything', async (reason) => {
    const { client } = fakeClient([
      { stop_reason: reason as Anthropic.Beta.BetaStopReason, content: [toolUse('t1', 'get_eta', { order_id: MINE.id })] as Anthropic.Beta.BetaContentBlock[] },
    ]);
    const toolbox = new SupportToolbox(CUSTOMER, asService(factsService()));
    await expect(new SupportAssistant(client, 'm').answer('q', toolbox, signal)).rejects.toEqual(new AssistantStopped(reason));
    expect(toolbox.toolsUsed).toEqual([]);
  });

  it('stops on an empty answer', async () => {
    const { client } = fakeClient([{ stop_reason: 'end_turn', content: [] }]);
    await expect(
      new SupportAssistant(client, 'm').answer('q', new SupportToolbox(CUSTOMER, asService(factsService())), signal),
    ).rejects.toMatchObject({ reason: 'empty_answer' });
  });

  it('gives up after a bounded number of round trips', async () => {
    const loop = Array.from({ length: 10 }, (_, i) => ({
      stop_reason: 'tool_use' as const,
      content: [toolUse(`t${i}`, 'get_eta', { order_id: MINE.id })] as Anthropic.Beta.BetaContentBlock[],
    }));
    const { client, create } = fakeClient(loop);
    await expect(
      new SupportAssistant(client, 'm').answer('q', new SupportToolbox(CUSTOMER, asService(factsService())), signal),
    ).rejects.toMatchObject({ reason: 'too_many_turns' });
    expect(create).toHaveBeenCalledTimes(6);
  });
});

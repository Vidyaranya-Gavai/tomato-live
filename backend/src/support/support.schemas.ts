import { z } from 'zod';

// The brief names the endpoint but not its body, so this accepts the obvious spellings: the question as
// `question`, `message` or `query`, and the order as `order_id` or `orderId`. Unknown fields are ignored.
export const askSchema = z
  .object({
    question: z.string().trim().min(1).max(1000).optional(),
    message: z.string().trim().min(1).max(1000).optional(),
    query: z.string().trim().min(1).max(1000).optional(),
    order_id: z.uuid().optional(),
    orderId: z.uuid().optional(),
  })
  .transform((body, ctx) => {
    const question = body.question ?? body.message ?? body.query;
    if (question === undefined) {
      ctx.addIssue({ code: 'custom', path: ['question'], message: 'question is required' });
      return z.NEVER;
    }
    return { question, order_id: (body.order_id ?? body.orderId)?.toLowerCase() };
  });
export type AskBody = z.infer<typeof askSchema>;

export const delaysQuerySchema = z.object({
  // Active orders to look at, oldest first.
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type DelaysQuery = z.infer<typeof delaysQuerySchema>;

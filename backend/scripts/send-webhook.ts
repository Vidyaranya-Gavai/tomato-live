// Plays the payment provider: sends a correctly signed payment.succeeded webhook.
//
//   npm run webhook:send -- <order_id> <amount> [--url=http://localhost:3000] [--event-id=evt_123] [--secret=...]
//
// Handy for a live demo, and for seeing exactly what the provider sends. Uses only
// Node built-ins, so it runs as it is (Node 24 runs TypeScript directly).
import { createHmac, randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const [orderId, amountText] = args.filter((a) => !a.startsWith('--'));

if (!orderId || amountText === undefined || Number.isNaN(Number(amountText))) {
  console.error('Usage: npm run webhook:send -- <order_id> <amount> [--url=...] [--event-id=...] [--secret=...]');
  process.exit(1);
}

const secret = flag('secret') ?? process.env.PAYMENT_WEBHOOK_SECRET;
if (!secret) {
  console.error('No secret: set PAYMENT_WEBHOOK_SECRET (npm run loads .env) or pass --secret=...');
  process.exit(1);
}

const url = `${flag('url') ?? process.env.API_URL ?? 'http://localhost:3000'}/api/payments/webhook`;
const body = JSON.stringify({
  id: flag('event-id') ?? `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: Number(amountText) },
});

// The signature covers "<timestamp>.<exact body>", so these exact bytes must be what is sent.
const timestamp = Math.floor(Date.now() / 1000);
const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

console.log(`POST ${url}`);
console.log(`X-Signature: t=${timestamp},v1=${signature}`);
console.log(body);

const response = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${timestamp},v1=${signature}` },
  body,
});
console.log(`\n-> ${response.status} ${await response.text()}`);

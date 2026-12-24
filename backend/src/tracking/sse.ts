// The wire format of Server-Sent Events. Every message ends with a blank line.

// A named event whose data is one line of JSON. JSON.stringify never emits a raw line break, so the
// payload can never be split into two `data:` lines or smuggle in a second event.
export function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// A comment line: ignored by clients, but it is traffic, so proxies and load balancers see a live connection.
export function sseComment(text: string): string {
  return `: ${text.replace(/[\r\n]+/g, ' ')}\n\n`;
}

// How long a browser waits before it reconnects on its own.
export function sseRetry(ms: number): string {
  return `retry: ${Math.max(0, Math.floor(ms))}\n\n`;
}

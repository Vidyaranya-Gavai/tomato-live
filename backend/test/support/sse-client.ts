export interface SseEvent {
  event: string;
  // The data line parsed as JSON.
  data: Record<string, any>;
  // When it reached the client.
  receivedAt: number;
}

// A client for Server-Sent Events that reads a real HTTP response, the way a customer's app would: it connects,
// collects what arrives, and can be waited on. (A browser's EventSource cannot be used here, and supertest
// buffers a whole response, which a stream never finishes.)
//
// When the server does not answer with a stream (a 401, 404, 429), `status` and `body` hold the plain answer
// and `closed` is already settled.
export class SseClient {
  status = 0;
  headers = new Headers();
  // The body of a response that was not a stream, as text.
  body = '';
  readonly events: SseEvent[] = [];
  readonly comments: string[] = [];
  // The first block seen, which carries `retry:` when the server sends the hint.
  retry?: number;
  // True once the server has ended the stream (or we aborted it).
  ended = false;
  readonly closed: Promise<void>;

  private readonly abort = new AbortController();
  private resolveClosed!: () => void;

  private constructor() {
    this.closed = new Promise<void>((resolve) => (this.resolveClosed = resolve));
  }

  static async open(url: string, init: { headers?: Record<string, string> } = {}): Promise<SseClient> {
    const client = new SseClient();
    const response = await fetch(url, { headers: init.headers, signal: client.abort.signal });
    client.status = response.status;
    client.headers = response.headers;
    if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
      client.body = await response.text();
      client.finish();
      return client;
    }
    void client.pump(response.body.getReader());
    return client;
  }

  // The names of the events received so far, in order.
  get names(): string[] {
    return this.events.map((e) => e.event);
  }

  // Waits for an event that satisfies `match` (looking at those already received too), or fails.
  async waitFor(
    description: string,
    match: (event: SseEvent) => boolean,
    timeoutMs = 6_000,
  ): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find(match);
      if (found) return found;
      if (this.ended) throw new Error(`the stream ended while waiting for ${description}; got: ${this.names.join(', ')}`);
      if (Date.now() > deadline) {
        throw new Error(`no ${description} within ${timeoutMs} ms; got: ${this.names.join(', ') || 'nothing'}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  // Waits for the next event with this name that arrives AFTER the ones already received.
  nextEvent(name: string, timeoutMs?: number): Promise<SseEvent> {
    const seen = this.events.length;
    return this.waitFor(`a new "${name}" event`, (e) => e.event === name && this.events.indexOf(e) >= seen, timeoutMs);
  }

  // Waits for the server to end the stream.
  async waitForEnd(timeoutMs = 6_000): Promise<void> {
    const timer = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`the stream did not end within ${timeoutMs} ms; got: ${this.names.join(', ')}`)), timeoutMs),
    );
    await Promise.race([this.closed, timer]);
  }

  // Hangs up, as a customer closing the page does.
  close(): void {
    this.abort.abort();
    this.finish();
  }

  private finish(): void {
    this.ended = true;
    this.resolveClosed();
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split: number;
        while ((split = buffer.indexOf('\n\n')) !== -1) {
          this.handle(buffer.slice(0, split));
          buffer = buffer.slice(split + 2);
        }
      }
    } catch {
      // Aborted by close(), or the connection dropped: either way the stream is over.
    } finally {
      this.finish();
    }
  }

  private handle(block: string): void {
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) this.comments.push(line.slice(1).trim());
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
      else if (line.startsWith('retry:')) this.retry = Number(line.slice(6).trim());
    }
    if (data) this.events.push({ event, data: JSON.parse(data), receivedAt: Date.now() });
  }
}

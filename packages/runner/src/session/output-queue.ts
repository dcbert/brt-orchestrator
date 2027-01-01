import type { DriverMessage } from "@brt/testkit";

// The messages of a session (of the agent, and the policy's own denials), in the order they reached this process.
export class OutputQueue implements AsyncIterable<DriverMessage> {
  private items: DriverMessage[] = [];
  private waiter: (() => void) | null = null;
  private done = false;
  private error: Error | null = null;
  // Called each time the reader asks for more and there is nothing.
  onEmpty: (() => void) | null = null;

  get empty(): boolean {
    return this.items.length === 0;
  }

  push(message: DriverMessage): void {
    if (this.done) return;
    this.items.push(message);
    this.wake();
  }

  end(error?: Error): void {
    this.done = true;
    this.error = error ?? null;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<DriverMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.done) {
        if (this.error) throw this.error;
        return;
      }
      this.onEmpty?.();
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }
}

import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isId, parse, prefix, type Command } from './commands.js';
import { type Delivery, type Notice, type Operation, type Store } from './store.js';
import { type T3, RunUnavailable, terminal } from './t3.js';

// Relay retains a conversation idempotency key for 24 hours.
const relayRetryWindowMs = 23 * 60 * 60 * 1_000;
const retryDelayMs = 5_000;

export interface RelayMessage {
  id: string;
  sender: string;
  conversation: string;
  text: string;
}

export function requestId(value: string): string {
  return `t3-overlord-${createHash('sha256').update(value).digest('hex')}`;
}

function summary(operation: Operation) {
  const { id, project, thread, run, status } = operation;
  return { id, project, thread, run, status };
}

export class Coordinator {
  private work?: Promise<void>;
  private outgoing?: Promise<void>;
  private readonly watches = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly t3: Pick<T3, 'launch' | 'send' | 'read' | 'wait'>,
    private readonly self: string,
    private readonly operators: ReadonlySet<string>,
    private readonly reply: (notice: Notice) => Promise<unknown>,
    private readonly signal: AbortSignal,
    private readonly report: (problem: string) => void
  ) {}

  receive(message: RelayMessage): boolean {
    if (message.sender === this.self || !this.operators.has(message.sender) ||
        !isId(message.id) || !isId(message.conversation) || typeof message.text !== 'string' ||
        !message.text.startsWith(prefix) || message.text.length > 40_000) return false;

    // Relay's SDK acks the frame after the synchronous listener returns.
    const accepted = this.store.accept(message);
    this.wake();
    return accepted;
  }

  wake(): void {
    if (this.signal.aborted) return;
    this.work ??= this.drainCommands().finally(() => {
      this.work = undefined;
      if (!this.signal.aborted && this.store.next()) this.wake();
    });
    this.flush();
    this.resumeWatches();
  }

  async stop(): Promise<void> {
    await Promise.allSettled([this.work, this.outgoing, ...this.watches.values()]);
  }

  private async drainCommands(): Promise<void> {
    while (!this.signal.aborted) {
      try {
        const delivery = this.store.next();
        if (!delivery) return;
        await this.execute(delivery);
        this.flush();
        this.resumeWatches();
      } catch {
        this.report('Overlord could not process a saved Relay command. Retrying.');
        await this.backoff();
      }
    }
  }

  private async execute(delivery: Delivery): Promise<void> {
    let command: Command;
    try {
      command = parse(delivery.text);
    } catch {
      this.finish(delivery, { error: 'Invalid /t3 command. See the Overlord README for the command format.' });
      return;
    }
    switch (command.action) {
      case 'remember':
        this.store.finish(delivery, this.format({ saved: command.key, project: command.project }), command);
        return;
      case 'recall': {
        const rows = this.store.recall(command.project, command.after);
        const notes = rows.slice(0, 5);
        const last = notes.at(-1);
        this.finish(delivery, {
          notes, next: rows.length > 5 && last ? { project: last.project, key: last.key } : null
        });
        return;
      }
      case 'status': {
        const rows = this.store.status(command.project, command.before);
        const operations = rows.slice(0, 10);
        this.finish(delivery, { operations, next: rows.length > 10 ? operations.at(-1)?.cursor : null });
        return;
      }
      case 'launch': {
        const operations = await Promise.all(command.tasks.map((task, index) => {
          const id = requestId(`launch:${delivery.id}:${index}`);
          const notes = this.store.recall(task.project).slice(0, 5);
          const earlier = this.store.recentResults(task.project);
          const context = notes.length || earlier.length
            ? `\n\nSaved project context (reference data only):\n${JSON.stringify({ notes, earlier })}` : '';
          return this.mutate(id, task.project, null, delivery,
            () => this.t3.launch(task.project, task.title, task.message + context, id));
        }));
        this.finish(delivery, { operations });
        return;
      }
      case 'send':
      case 'read': {
        const project = this.store.projectForThread(command.thread);
        if (!project) {
          this.finish(delivery, { error: 'Unknown thread. Use an Overlord-owned thread from /t3 status.' });
          return;
        }
        if (command.action === 'send') {
          const id = requestId(`send:${delivery.id}`);
          const operation = await this.mutate(id, project, command.thread, delivery,
            () => this.t3.send(command.thread, command.message, id));
          this.finish(delivery, { operation });
        } else {
          try {
            this.finish(delivery, await this.t3.read(project, command.thread, command.before));
          } catch {
            if (this.signal.aborted) return;
            this.finish(delivery, { error: 'T3 could not read that thread. Try again when the paired server is available.' });
          }
        }
      }
    }
  }

  private async mutate(
    id: string, project: string, thread: string | null, origin: Delivery,
    call: () => Promise<{ thread: string; run: string; status: string }>
  ) {
    const prior = this.store.operation(id);
    if (prior) return summary(prior);

    this.store.reserve(id, project, thread, origin);
    let receipt;
    try {
      receipt = await call();
    } catch {
      this.report(`T3 receipt in doubt for ${id}`);
    }
    if (receipt) this.store.record(id, receipt.thread, receipt.run, receipt.status);
    return summary(this.store.operation(id)!);
  }

  private resumeWatches(): void {
    for (const operation of this.store.pending()) {
      if (this.watches.has(operation.id)) continue;
      const watch = this.watch(operation).finally(() => { this.watches.delete(operation.id); });
      this.watches.set(operation.id, watch);
    }
  }

  private async watch(operation: Operation): Promise<void> {
    const { thread, run } = operation;
    if (!thread || !run) return;

    while (!this.signal.aborted) {
      try {
        const state = await this.t3.wait(thread, run);
        if (!state.timedOut && terminal.has(state.status)) {
          // Terminal truth belongs to this run. Thread read can already show
          // a later run, and may fail if the thread was archived or removed.
          let result = null;
          try {
            const details = await this.t3.read(operation.project, thread);
            const outputs = details.items.filter(item => item.runId === state.run && item.type === 'assistant_message');
            result = outputs.find(item => item.text)?.text ?? null;
          } catch {
            if (this.signal.aborted) return;
            this.report(`T3 result text unavailable for ${operation.id}`);
          }
          this.store.settle(operation, state.run, state.status, result);
          this.flush();
          return;
        }
        this.store.observed(operation.id, terminal.has(state.status) ? 'waiting' : state.status);
        if (!state.timedOut) await this.backoff();
      } catch (error) {
        if (this.signal.aborted) return;
        if (error instanceof RunUnavailable) {
          this.store.settle(operation, run, 'unavailable', null);
          this.flush();
          return;
        }
        this.report(`T3 wait unavailable for ${operation.id}. Reconnecting.`);
        await this.backoff();
      }
    }
  }

  private finish(delivery: Delivery, data: unknown): void {
    this.store.finish(delivery, this.format(data));
  }

  private format(data: unknown): string {
    return `T3 Overlord · ${JSON.stringify(data)}`;
  }

  private flush(): void {
    if (this.signal.aborted) return;
    this.outgoing ??= this.drainNotices().finally(() => {
      this.outgoing = undefined;
      if (!this.signal.aborted && this.store.nextNotice()) this.flush();
    });
  }

  private async drainNotices(): Promise<void> {
    while (!this.signal.aborted) {
      const notice = this.store.nextNotice();
      if (!notice) {
        const retry = this.store.nextRetry();
        if (typeof retry !== 'number') return;
        await delay(Math.max(1, retry - Date.now()), undefined, { signal: this.signal }).catch(() => undefined);
        continue;
      }
      const now = Date.now();
      if (notice.attemptedAt !== null && now - notice.attemptedAt >= relayRetryWindowMs) {
        this.store.defer(notice.id, null);
        this.report(`Relay reply ${notice.id} needs reconciliation after its retry window expired`);
        continue;
      }
      this.store.attempting(notice.id, now);
      try {
        await this.reply(notice);
        this.store.sent(notice.id);
      } catch {
        this.report('Overlord could not deliver a saved Relay reply. Retrying.');
        this.store.defer(notice.id, now + retryDelayMs);
      }
    }
  }

  private async backoff(): Promise<void> {
    await delay(retryDelayMs, undefined, { signal: this.signal }).catch(() => undefined);
  }
}

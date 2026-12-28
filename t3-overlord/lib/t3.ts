import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const tools = ['t3_environment_read', 't3_thread_launch', 't3_thread_send', 't3_thread_read', 't3_thread_wait'] as const;
type Tool = typeof tools[number];
const readTimeout = 15_000;
const waitTimeout = 40_000;

export const terminal = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'rolled_back']);
const runStates = new Set(['preparing', 'queued', 'starting', 'running', 'waiting', ...terminal]);
export class RunUnavailable extends Error {}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}

function readStatus(value: unknown): string {
  if (typeof value !== 'string' || !runStates.has(value)) throw new Error('Unexpected T3 run status');
  return value;
}

function readId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 160) throw new Error('Invalid T3 identifier');
  return value;
}

export class T3 {
  private readonly url: URL;
  private connection?: Promise<Client>;
  private environment?: string;

  constructor(url: string, private readonly token: string, private readonly signal: AbortSignal) {
    this.url = new URL(url);
    if (this.url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(this.url.hostname) ||
        this.url.pathname !== '/mcp' || this.url.search || this.url.hash || this.url.username || this.url.password) {
      throw new Error('Use the paired T3 HTTP /mcp endpoint on 127.0.0.1 or [::1]');
    }
  }

  async identify(): Promise<string> {
    await this.connect();
    return this.environment!;
  }

  async launch(project: string, title: string, message: string, id: string) {
    const reply = await this.call('t3_thread_launch', {
      projectId: project, title, message, clientRequestId: id, runtimeMode: 'approval-required'
    });
    if (reply.projectId !== project) throw new Error('Unexpected T3 launch project');
    return { thread: readId(reply.threadId), run: readId(reply.runId), status: readStatus(reply.status) };
  }

  async send(thread: string, message: string, id: string) {
    const reply = await this.call('t3_thread_send', { threadId: thread, message, clientRequestId: id, mode: 'queue' });
    if (reply.threadId !== thread || !['started', 'queued', 'restarted', 'steered'].includes(String(reply.delivery))) {
      throw new Error('Unexpected T3 queue receipt');
    }
    return { thread, run: readId(reply.runId), status: readStatus(reply.status) };
  }

  async read(project: string, thread: string, before?: number) {
    const reply = await this.call('t3_thread_read', {
      threadId: thread, view: 'messages', limit: 6, maxCharsPerItem: 600,
      ...(before === undefined ? {} : { beforePosition: before })
    });
    const detail = record(reply.thread);
    if (detail.threadId !== thread || detail.projectId !== project || !Array.isArray(reply.items)) {
      throw new Error('Unexpected T3 read result');
    }
    return {
      thread, project, status: detail.status === 'idle' ? 'idle' : readStatus(detail.status),
      archived: detail.archived === true,
      earlierPosition: Number.isSafeInteger(reply.earlierPosition) ? reply.earlierPosition as number : null,
      items: reply.items.map(record).slice(0, 6).map(item => ({
        runId: item.runId,
        type: item.type,
        text: typeof item.text === 'string' ? item.text.slice(0, 600) : null,
        truncated: item.textTruncated === true
      }))
    };
  }

  async wait(thread: string, run: string) {
    const reply = await this.call('t3_thread_wait', { threadId: thread, runId: run, timeoutMs: waitTimeout });
    if (reply.threadId !== thread || typeof reply.timedOut !== 'boolean') {
      throw new Error('Unexpected T3 wait result');
    }
    // T3 can follow a restart continuation of the requested run.
    return { run: readId(reply.runId), status: readStatus(reply.status), timedOut: reply.timedOut };
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    if (connection) await connection.then(client => client.close(), () => undefined);
  }

  private connect(): Promise<Client> {
    this.connection ??= this.open().catch(error => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  private async open(): Promise<Client> {
    const client = new Client({ name: 't3-overlord', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(this.url, {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
      // Disallow redirects for every request, including background GET streams.
      fetch: (input, init) => fetch(input, { ...init, redirect: 'error' })
    });
    const options = { timeout: readTimeout, signal: this.signal };
    try {
      await client.connect(transport, options);
      const available = new Set<string>();
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      do {
        const page = await client.listTools({ cursor }, options);
        for (const tool of page.tools) available.add(tool.name);
        cursor = page.nextCursor;
        if (!cursor) break;
        if (seenCursors.has(cursor) || seenCursors.size === 30) throw new Error('Invalid T3 tool pagination');
        seenCursors.add(cursor);
      } while (cursor && tools.some(tool => !available.has(tool)));
      if (tools.some(tool => !available.has(tool))) throw new Error('Paired T3 MCP server lacks required tools');
      const environment = readId((await this.invoke(client, 't3_environment_read', {})).environmentId);
      if (this.environment && this.environment !== environment) throw new Error('T3 environment changed');
      this.environment = environment;
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private async call(name: Tool, args: Record<string, unknown>) {
    const connection = this.connect();
    try {
      return await this.invoke(await connection, name, args);
    } catch (error) {
      // A missing MCP session needs a new handshake. A failed individual call
      // can leave the session and its concurrent waits or mutations usable.
      if (this.connection === connection && error instanceof StreamableHTTPError && error.code === 404) {
        await this.close();
      }
      throw error;
    }
  }

  private async invoke(client: Client, name: Tool, args: Record<string, unknown>) {
    const reply = await client.callTool({ name, arguments: args }, undefined, {
      signal: this.signal, timeout: name === 't3_thread_wait' ? waitTimeout + 8_000 : readTimeout
    });
    if (reply.isError) {
      const code = record(reply.structuredContent ?? {}).code;
      const text = Array.isArray(reply.content)
        ? reply.content.find(part => part.type === 'text')?.text : undefined;
      // T3's current tool error bridge generally keeps the message and drops
      // the typed code. Recognize only its explicit missing-thread/run errors.
      if (name === 't3_thread_wait' && (
        code === 'thread_not_found' || code === 'run_not_found' ||
        text === 'The thread was not found.' ||
        text === `Thread ${args.threadId} was not found.` ||
        text?.startsWith(`Thread ${args.threadId} was not found in project `) ||
        text === `Run ${args.runId} does not belong to thread ${args.threadId}.`
      )) {
        throw new RunUnavailable('T3 no longer exposes the requested thread or run');
      }
      throw new Error('T3 refused the tool call');
    }
    if (reply.structuredContent) return record(reply.structuredContent);
    if (Array.isArray(reply.content)) {
      for (const part of reply.content) {
        if (part.type === 'text' && typeof part.text === 'string') return record(JSON.parse(part.text));
      }
    }
    throw new Error('T3 returned no structured result');
  }
}

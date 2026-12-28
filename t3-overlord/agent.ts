import { pathToFileURL } from 'node:url';
import { AgentClient, HttpClient } from '@relaycast/sdk';
import persona from './persona.js';
import { isId } from './lib/commands.js';
import { Coordinator, requestId } from './lib/coordinator.js';
import { type Notice, Store } from './lib/store.js';
import { T3 } from './lib/t3.js';

function required(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`Set ${key} before starting Overlord`);
  return value;
}

export function relayClient(token: string, baseUrl: string): AgentClient {
  // The direct-node socket already sends node heartbeats. Avoid an in-flight
  // REST heartbeat delaying socket close after a failed durable inbox write.
  return new AgentClient(new HttpClient({ apiKey: token, baseUrl, retryPolicy: { maxRetries: 0 } }), { autoHeartbeatMs: false });
}

export function connectRelay(
  relay: AgentClient,
  coordinator: Pick<Coordinator, 'receive' | 'wake'>,
  fail: (message: string) => void
): () => Promise<void> {
  let closing: Promise<void> | undefined;
  const disconnect = () => closing ??= relay.disconnect();
  relay.connect();
  relay.on.dmReceived(event => {
    const message = event.message;
    if (!message) return;
    try {
      coordinator.receive({ id: message.id, sender: message.agentId, conversation: event.conversationId, text: message.text });
    } catch (error) {
      // Close before another frame can cumulatively acknowledge this one.
      void disconnect();
      fail('Overlord could not persist a Relay delivery');
      throw error;
    }
  });
  relay.on.connected(() => coordinator.wake());
  relay.on.permanentlyDisconnected(() => fail('Overlord lost its Relay connection'));
  return disconnect;
}

export async function sendNotice(relay: AgentClient, self: string, notice: Notice): Promise<void> {
  // The direct DM API resolves recipients by name. Recheck the originating
  // conversation and immutable sender ID immediately before using that name.
  const conversations = await relay.dms.conversations({ limit: 100 });
  const origin = conversations.find(conversation => conversation.id === notice.conversation);
  const recipient = origin?.participants.find(person => person.agentId === notice.sender);
  if (origin?.type !== '1:1' || origin.participants.length !== 2 || !recipient ||
      !origin.participants.some(person => person.agentId === self) || recipient.agentId === self ||
      !recipient.agentName || recipient.agentName === '@self') {
    throw new Error('Could not verify the original direct Relay recipient');
  }
  await relay.dm(recipient.agentName, notice.text, { idempotencyKey: requestId(notice.id) });
}

async function main(): Promise<void> {
  const token = required('T3_OVERLORD_RELAY_TOKEN');
  const baseUrl = new URL(process.env.T3_OVERLORD_RELAY_URL ?? 'https://cast.agentrelay.com');
  if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password ||
      baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
    throw new Error('T3_OVERLORD_RELAY_URL must be a plain HTTPS origin');
  }
  const operators = new Set(required('T3_OVERLORD_OPERATORS').split(',').map(id => id.trim()));
  if (![...operators].every(isId)) throw new Error('T3_OVERLORD_OPERATORS must contain Relay agent IDs');

  const relay = relayClient(token, baseUrl.origin);
  const controller = new AbortController();
  const shutdown = () => controller.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  let fatal = false;
  const fail = (message: string) => {
    fatal = true;
    console.error(message);
    shutdown();
  };
  const aborted = new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }));

  const t3 = new T3(required('T3_OVERLORD_MCP_URL'), required('T3_OVERLORD_MCP_TOKEN'), controller.signal);
  const store = new Store(required('T3_OVERLORD_STATE_DIR'));
  let coordinator: Coordinator | undefined;
  let disconnect: (() => Promise<void>) | undefined;
  try {
    const me = await relay.me().catch(() => { throw new Error('Could not authenticate the Overlord Relay agent'); });
    if (me.name !== persona.id || me.type !== 'agent') throw new Error(`Use a dedicated Relay agent named ${persona.id}`);
    const environment = await t3.identify().catch(() => {
      throw new Error('Could not verify the paired T3 environment and required MCP tools');
    });
    store.bind(me.id, environment);
    coordinator = new Coordinator(store, t3, me.id, operators,
      notice => {
        if (!operators.has(notice.sender)) throw new Error('Relay recipient is no longer an operator');
        return sendNotice(relay, me.id, notice);
      },
      controller.signal, message => console.error(message)
    );

    if (controller.signal.aborted) return;
    disconnect = connectRelay(relay, coordinator, fail);
    coordinator.wake();
    console.info(`Started ${persona.id} for T3 environment ${environment}`);
    await aborted;
  } finally {
    const closing = disconnect?.();
    await t3.close();
    await coordinator?.stop();
    await closing;
    store.close();
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
  if (fatal) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Overlord failed to start');
    process.exitCode = 1;
  });
}

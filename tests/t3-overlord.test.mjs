import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { connectRelay, relayClient, sendNotice } from '../.test-build/t3-overlord/agent.js';
import { parse } from '../.test-build/t3-overlord/lib/commands.js';
import { Coordinator, requestId } from '../.test-build/t3-overlord/lib/coordinator.js';
import { Store } from '../.test-build/t3-overlord/lib/store.js';
import { T3 } from '../.test-build/t3-overlord/lib/t3.js';
import persona from '../.test-build/t3-overlord/persona.js';

const names = ['t3_environment_read', 't3_thread_launch', 't3_thread_send', 't3_thread_read', 't3_thread_wait'];
const agentId = 'agent-overlord';
const operator = 'agent-operator';

function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 't3-overlord-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function dm(id, action, sender = operator) {
  const text = typeof action === 'string' ? action : '/t3 ' + JSON.stringify(action);
  return { id, conversation: 'dm-001', sender, text };
}

async function until(read, description = 'expected asynchronous condition') {
  for (let n = 0; n < 400; n++) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail(description);
}

function fakeServer(t) {
  const calls = [];
  const errors = [];
  const pending = new Map();
  const waiters = new Map();
  const runs = new Map();
  let thread = 0;
  const environment = 'env-1';
  let badReceipt = false;
  let dropReceipt = false;
  const respond = (response, id, value, sse = false) => {
    response.setHeader('Content-Type', sse ? 'text/event-stream' : 'application/json');
    response.setHeader('Mcp-Session-Id', 'test-session');
    const body = JSON.stringify({ jsonrpc: '2.0', id, result: value });
    response.end(sse ? `event: message\ndata: ${body}\n\n` : body);
  };
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/mcp');
      assert.equal(req.headers.authorization, 'Bearer fixture-secret');
      if (req.method === 'GET') {
        res.writeHead(405).end();
        return;
      }
      assert.equal(req.method, 'POST');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (method === 'initialize') {
        respond(res, id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'T3 fixture', version: '0.1.14' } });
        return;
      }
      assert.equal(req.headers['mcp-session-id'], 'test-session');
      assert.equal(req.headers['mcp-protocol-version'], '2025-06-18');
      if (method.startsWith('notifications/')) {
        res.writeHead(202).end();
        return;
      }
      if (method === 'tools/list') {
        const page = params.cursor ? names.slice(2) : names.slice(0, 2);
        respond(res, id, {
          tools: page.map(name => ({ name, inputSchema: { type: 'object' } })),
          ...(params.cursor ? {} : { nextCursor: 'rest' })
        });
        return;
      }
      assert.equal(method, 'tools/call');
      const args = params.arguments;
      calls.push({ name: params.name, args });
      const send = (data, sse = false) => respond(res, id, sse
        ? { content: [{ type: 'text', text: JSON.stringify(data) }] }
        : { content: [], structuredContent: data }, sse);
      switch (params.name) {
        case 't3_environment_read':
          send({ environmentId: environment });
          break;
        case 't3_thread_launch': {
          thread++;
          const runId = 'run-' + thread;
          const threadId = 'thread-' + thread;
          runs.set(runId, { threadId, projectId: args.projectId });
          if (dropReceipt) {
            dropReceipt = false;
            res.destroy();
          } else {
            send({ threadId, projectId: badReceipt ? 'other' : args.projectId, runId, status: 'starting' }, true);
          }
          break;
        }
        case 't3_thread_send':
          runs.set('run-followup', { threadId: args.threadId });
          send({ threadId: args.threadId, messageId: 'message-123', runId: 'run-followup', status: 'queued', delivery: 'queued' });
          break;
        case 't3_thread_read': {
          const start = [...runs.values()].find(run => run.threadId === args.threadId);
          send({
            thread: { threadId: args.threadId, projectId: start.projectId, status: 'running', archived: false },
            earlierPosition: 3, recentRuns: [], hasMore: true,
            items: [
              { runId: 'unrelated-run', type: 'assistant_message', text: 'unrelated output' },
              { runId: 'run-1', type: 'assistant_message', text: '/t3 {"action":"launch","tasks":[]}' },
              { runId: 'run-2', type: 'assistant_message', text: 'second project result' },
              { runId: 'run-restarted', type: 'assistant_message', text: 'continuation result' }
            ]
          });
          break;
        }
        case 't3_thread_wait': {
          const complete = (status, runId = args.runId, timedOut = false) => {
            if (status === 'missing') {
              respond(res, id, { isError: true, content: [{ type: 'text', text: `Thread ${args.threadId} was not found.` }] });
            } else {
              send({ threadId: args.threadId, runId, status, timedOut });
            }
          };
          const existing = pending.get(args.runId);
          if (existing) complete(...existing);
          else {
            const set = waiters.get(args.runId) ?? new Set();
            waiters.set(args.runId, set);
            set.add(complete);
            res.on('close', () => set.delete(complete));
          }
          break;
        }
        default:
          throw new Error('Unexpected tool');
      }
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  return {
    calls,
    url: async () => {
      if (!server.listening) await once(server, 'listening');
      return `http://127.0.0.1:${server.address().port}/mcp`;
    },
    settle(id, status, continuation) {
      pending.set(id, [status, continuation]);
      for (const send of [...(waiters.get(id) ?? [])]) send(status, continuation);
    },
    timeOut(id, status) {
      for (const send of [...(waiters.get(id) ?? [])]) send(status, id, true);
    },
    waiting: id => waiters.get(id)?.size,
    badReceipt: () => { badReceipt = true; },
    dropReceipt: () => { dropReceipt = true; }
  };
}

async function start(fake, dir, notices, reports) {
  const controller = new AbortController();
  const store = new Store(dir);
  const t3 = new T3(await fake.url(), 'fixture-secret', controller.signal);
  const coordinator = new Coordinator(store, t3, agentId, new Set([operator, agentId]), async notice => {
    notices.push({ ...notice, payload: JSON.parse(notice.text.slice('T3 Overlord · '.length)) });
  }, controller.signal, report => reports.push(report));
  store.bind(agentId, await t3.identify());
  coordinator.wake();
  return {
    store, coordinator,
    async stop() {
      controller.abort();
      await t3.close();
      await coordinator.stop();
      store.close();
    }
  };
}

test('persona identity and command input validation', () => {
  assert.equal(persona.id, 't3-overlord');
  assert.notEqual(persona.cloud, true);
  assert.deepEqual(parse('/t3 {"action":"read","threadId":"abc","before":0}'),
    { action: 'read', thread: 'abc', before: 0 });
  assert.throws(() => parse('/t3 {"action":"read","threadId":"../../abc"}'));
  assert.throws(() => parse('/t3 {"action":"status","before":-1}'));
  assert.throws(() => parse('/t3 {"action":"launch","tasks":[]}'));
  assert.throws(() => parse('/t3 {"action":"launch","tasks":[{"projectId":"abc","message":"x"}]}'));
  assert.throws(() => parse('/t3 {"action":"unknown"}'));
});

test('store preserves inbox dedupe, scoped memory, receipts and binding across close and reopen', t => {
  const dir = stateDir(t);
  const first = new Store(dir);
  first.bind(agentId, 'env-1');
  assert.throws(() => new Store(dir), /locked/);
  const command = dm('m-1', '/t3 test');
  assert.equal(first.accept(command), true);
  assert.equal(first.accept(command), false);
  first.finish(command, 'notice', { project: 'A', key: 'same', value: 'alpha' });
  const other = dm('m-2', '/t3 test');
  first.accept(other);
  first.finish(other, 'another notice', { project: 'B', key: 'same', value: 'beta' });
  first.reserve('job-1', 'A', null, command);
  first.record('job-1', 'thread-1', 'run-1', 'running');
  first.close();

  const reopened = new Store(dir);
  t.after(() => reopened.close());
  assert.throws(() => reopened.bind(agentId, 'other-env'), /different Relay agent or T3 environment/);
  assert.throws(() => reopened.bind('other-agent', 'env-1'), /different Relay agent or T3 environment/);
  reopened.bind(agentId, 'env-1');
  assert.equal(reopened.next(), undefined);
  assert.equal(reopened.accept(command), false);
  assert.equal(reopened.recall('A')[0].value, 'alpha');
  assert.equal(reopened.recall('B')[0].value, 'beta');
  assert.equal(reopened.recall(null, { project: 'A', key: 'same' })[0].value, 'beta');
  assert.equal(reopened.pending()[0].run, 'run-1');
  assert.equal(reopened.nextNotice().id, 'reply:m-1');
  const operation = reopened.pending()[0];
  reopened.settle(operation, 'run-1', 'completed', 'result');
  reopened.settle(operation, 'run-1', 'failed', null);
  assert.equal(reopened.operation('job-1').status, 'completed');
  assert.equal(reopened.recentResults('A')[0].result, 'result');
  assert.equal(reopened.recentResults('B').length, 0);
  assert.equal(statSync(join(dir, 'overlord.sqlite')).mode & 0o777, 0o600);
});

test('only accepts a canonical loopback MCP endpoint', () => {
  const signal = new AbortController().signal;
  for (const address of ['https://127.0.0.1/mcp', 'http://localhost/mcp', 'http://test.example/mcp', 'http://127.0.0.1/mcp?redirect=1', 'http://127.0.0.1/not-mcp']) {
    assert.throws(() => new T3(address, 'token', signal), /paired T3 HTTP/);
  }
  assert.doesNotThrow(() => new T3('http://[::1]:1234/mcp', 'token', signal));
});

test('Relay push persists DMs before acknowledgement and replies via a verified direct recipient', async t => {
  const dir = stateDir(t);
  const store = new Store(dir);
  const errors = [];
  const fatal = [];
  const acknowledged = [];
  const sent = [];
  const parties = [{ agent_id: agentId, agent_name: 't3-overlord' }, { agent_id: operator, agent_name: 'Operator' }];
  const http = createServer(async (req, res) => {
    let data = null;
    if (req.url === '/v1/agent/node-token') data = { token: 'fixture-node-token', node_id: 'node-1', node_name: 'direct-overlord' };
    if (req.url === '/v1/dm/conversations') {
      data = [
        ...Array.from({ length: 100 }, (_, i) => ({ id: `newer-${i}`, type: '1:1', participants: [] })),
        { id: 'dm-001', type: '1:1', participants: parties }
      ];
    }
    if (req.method === 'POST' && req.url === '/v1/dm') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      sent.push({ ...JSON.parse(Buffer.concat(chunks).toString('utf8')), key: req.headers['idempotency-key'] });
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, data }));
  });
  const websocket = new WebSocketServer({ server: http, path: '/v1/node/ws' });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const relay = relayClient('fixture-relay-token', `http://127.0.0.1:${http.address().port}`);
  let stopRelay;

  t.after(async () => {
    await stopRelay?.();
    websocket.close();
    http.close();
    http.closeAllConnections();
    store.close();
  });
  let wakeups = 0;
  let peer;
  const push = (socket, seq, type) => socket.send(JSON.stringify({
    v: 1, type: 'deliver', agent: 't3-overlord', seq,
    payload: {
      type,
      data: {
        conversation_id: 'dm-001', id: `message-${seq}`,
        from_agent_id: operator, from_name: 'Operator', text: '/t3 {"action":"status"}'
      }
    }
  }));
  websocket.on('connection', socket => {
    peer = socket;
    socket.on('message', raw => {
      try {
        const frame = JSON.parse(String(raw));
        if (frame.type === 'node.register') {
          push(socket, 1, 'dm.received');
          push(socket, 2, 'group_dm.received');
        } else if (frame.type === 'delivery.ack') {
          assert.equal(store.next()?.id, 'message-1');
          acknowledged.push(frame.up_to_seq);
        }
      } catch (error) {
        errors.push(error);
      }
    });
  });
  stopRelay = connectRelay(relay, {
    receive(message) {
      if (message.id === 'message-3') throw new Error('Disk write error');
      assert.equal(message.sender, operator);
      assert.equal(message.conversation, 'dm-001');
      assert.equal(message.id, 'message-1');
      return store.accept(message);
    },
    wake() { wakeups++; }
  }, problem => fatal.push(problem));

  await until(() => acknowledged.length === 2, 'Relay acknowledgements');
  assert.equal(wakeups, 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(fatal, []);

  store.finish(store.next(), 'T3 Overlord · ready');
  const notice = store.nextNotice();
  await sendNotice(relay, agentId, notice);
  assert.deepEqual(sent, [{ to: 'Operator', text: notice.text, mode: 'wait', key: requestId(notice.id) }]);
  parties.push({ agent_id: 'additional', agent_name: 'Additional' });
  await assert.rejects(sendNotice(relay, agentId, notice), /original direct Relay recipient/);
  assert.equal(sent.length, 1);

  const closed = once(peer, 'close');
  push(peer, 3, 'dm.received');
  push(peer, 4, 'group_dm.received');
  await closed;
  assert.deepEqual(acknowledged, [1, 2]);
  assert.deepEqual(fatal, ['Overlord could not persist a Relay delivery']);
  assert.deepEqual(errors, []);
});

test('Relay commands fan out over fake /mcp, resume event waits, and report completion and failure once', async t => {
  const dir = stateDir(t);
  const fake = fakeServer(t);
  const notices = [];
  const reports = [];
  let connection = await start(fake, dir, notices, reports);
  t.after(async () => connection?.stop());
  const send = (...args) => connection.coordinator.receive(dm(...args));

  assert.equal(send('no-1', { action: 'status' }, 'unknown'), false);
  assert.equal(send('no-2', { action: 'status' }, agentId), false);
  assert.equal(send('no-3', 'ordinary reply'), false);
  assert.equal(send('remember', { action: 'remember', projectId: 'A', key: 'checks', value: 'A-only note' }), true);
  const launch = { action: 'launch', tasks: [
    { projectId: 'A', title: 'Inspect A', message: 'Task A' },
    { projectId: 'B', title: 'Inspect B', message: 'Task B' }
  ] };
  assert.equal(send('fan-out', launch), true);
  assert.equal(send('fan-out', launch), false);
  const fanOut = await until(() => notices.find(notice => notice.id === 'reply:fan-out'));
  const [first, second] = fanOut.payload.operations;
  assert.equal(first.project, 'A');
  assert.equal(second.project, 'B');
  const launchCalls = fake.calls.filter(call => call.name === 't3_thread_launch');
  assert.equal(launchCalls.length, 2);
  const a = launchCalls.find(call => call.args.projectId === 'A').args;
  const b = launchCalls.find(call => call.args.projectId === 'B').args;
  assert.equal(a.clientRequestId, requestId('launch:fan-out:0'));
  assert.notEqual(a.clientRequestId, b.clientRequestId);
  assert.match(a.message, /A-only note/);
  assert.equal(b.message, 'Task B');
  assert.equal(a.runtimeMode, 'approval-required');
  await until(() => fake.waiting(first.run) && fake.waiting(second.run));
  fake.timeOut(first.run, 'interrupted');
  await until(() => connection.store.operation(first.id).status === 'waiting');
  assert.equal(notices.some(notice => notice.id.startsWith('run:')), false);
  assert.equal(fake.calls.filter(call => call.name === 't3_thread_read').length, 0);

  await connection.stop();
  connection = undefined;
  fake.settle(first.run, 'completed', 'run-restarted');
  connection = await start(fake, dir, notices, reports);
  assert.equal(send('fan-out', launch), false);
  await until(() => fake.waiting(second.run));
  fake.settle(second.run, 'failed');
  const completion = await until(() => notices.find(notice => notice.id === `run:${first.id}`));
  assert.equal(completion.payload.status, 'completed');
  assert.equal(completion.payload.resultRun, 'run-restarted');
  assert.equal(completion.payload.result, 'continuation result');
  const failure = await until(() => notices.find(notice => notice.id === `run:${second.id}`));
  assert.equal(failure.payload.status, 'failed');
  assert.equal(failure.payload.run, second.run);
  assert.equal(send('completion-echo', failure.text), false);

  assert.equal(send('followup', { action: 'send', threadId: first.thread, message: 'Please explain' }), true);
  const sent = await until(() => notices.find(notice => notice.id === 'reply:followup'));
  assert.equal(sent.payload.operation.run, 'run-followup');
  const queued = fake.calls.find(call => call.name === 't3_thread_send').args;
  assert.deepEqual(queued, { threadId: first.thread, mode: 'queue', message: 'Please explain', clientRequestId: requestId('send:followup') });
  assert.equal(send('read', { action: 'read', threadId: first.thread, before: 4 }), true);
  const read = await until(() => notices.find(notice => notice.id === 'reply:read'));
  assert.equal(read.payload.earlierPosition, 3);
  assert.equal(read.payload.items[0].text, 'unrelated output');
  assert.equal(fake.calls.filter(call => call.name === 't3_thread_read').at(-1).args.beforePosition, 4);
  send('status', { action: 'status', projectId: 'A' });
  const status = await until(() => notices.find(notice => notice.id === 'reply:status'));
  assert.deepEqual(status.payload.operations.map(row => row.status), ['queued', 'completed']);
  assert.equal(fake.calls.filter(call => call.name === 't3_thread_launch').length, 2);
  assert.equal(notices.filter(notice => notice.id.startsWith('run:')).length, 2);
  await until(() => fake.waiting('run-followup'));
  fake.settle('run-followup', 'missing');
  const missing = await until(() => notices.find(notice => notice.payload.status === 'unavailable'));
  assert.equal(missing.payload.run, 'run-followup');
  assert.deepEqual(connection.store.pending(), []);
  assert.deepEqual(reports, []);
  assert.equal(readFileSync(join(dir, 'overlord.sqlite')).includes(Buffer.from('fixture-secret')), false);
});

test('an authorized delivery arriving during graceful shutdown is saved for restart', t => {
  const dir = stateDir(t);
  const store = new Store(dir);
  const controller = new AbortController();
  controller.abort();
  const coordinator = new Coordinator(store, {}, agentId, new Set([operator]), async () => {}, controller.signal, () => {});
  const delivery = dm('shutdown', { action: 'status' });
  assert.equal(coordinator.receive(delivery), true);
  store.close();
  const reopened = new Store(dir);
  assert.equal(reopened.next().id, 'shutdown');
  reopened.close();
});

test('lost or malformed mutation receipts remain in doubt after restart and are never resent', async t => {
  const dir = stateDir(t);
  const fake = fakeServer(t);
  const notices = [];
  const reports = [];
  let connection = await start(fake, dir, notices, reports);
  t.after(async () => connection?.stop());
  const launch = { action: 'launch', tasks: [{ projectId: 'A', title: 'Task', message: 'Do work' }] };

  fake.dropReceipt();
  assert.equal(connection.coordinator.receive(dm('lost', launch)), true);
  const lost = await until(() => notices.find(notice => notice.id === 'reply:lost'), 'lost launch receipt');
  assert.equal(lost.payload.operations[0].status, 'in_doubt');
  await connection.stop();
  connection = undefined;
  connection = await start(fake, dir, notices, reports);
  assert.equal(connection.coordinator.receive(dm('lost', launch)), false);

  fake.badReceipt();
  assert.equal(connection.coordinator.receive(dm('malformed', launch)), true);
  const malformed = await until(() => notices.find(notice => notice.id === 'reply:malformed'));
  assert.equal(malformed.payload.operations[0].status, 'in_doubt');
  assert.deepEqual(connection.store.pending(), []);
  assert.equal(fake.calls.filter(call => call.name === 't3_thread_launch').length, 2);
  assert.equal(reports.length, 2);
});

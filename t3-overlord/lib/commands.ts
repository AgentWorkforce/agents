import { record } from './t3.js';

type Task = { project: string; title: string; message: string };
export type Command =
  | { action: 'launch'; tasks: Task[] }
  | { action: 'send'; thread: string; message: string }
  | { action: 'read'; thread: string; before?: number }
  | { action: 'remember'; project: string; key: string; value: string }
  | { action: 'recall'; project: string | null; after?: { project: string; key: string } }
  | { action: 'status'; project: string | null; before: number | null };

export const prefix = '/t3 ';
const identifier = /^[a-z0-9][a-z0-9._:-]{0,159}$/i;

export function isId(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value);
}

function id(value: unknown): string {
  if (!isId(value)) throw new Error('Expected a project, thread, or note identifier');
  return value;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`Expected nonempty text of at most ${max} characters`);
  }
  return value;
}

function position(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Expected a nonnegative cursor');
  }
  return value;
}

export function parse(input: string): Command {
  const value = record(JSON.parse(input.slice(prefix.length)));
  switch (value.action) {
    case 'launch': {
      if (!Array.isArray(value.tasks) || value.tasks.length < 1 || value.tasks.length > 8) {
        throw new Error('Launch expects 1 to 8 tasks');
      }
      const tasks = value.tasks.map(raw => {
        const task = record(raw);
        return { project: id(task.projectId), title: text(task.title, 120), message: text(task.message, 4_000) };
      });
      return { action: value.action, tasks };
    }
    case 'send':
      return { action: value.action, thread: id(value.threadId), message: text(value.message, 4_000) };
    case 'read':
      return { action: value.action, thread: id(value.threadId), before: position(value.before) };
    case 'remember':
      return { action: value.action, project: id(value.projectId), key: id(value.key), value: text(value.value, 600) };
    case 'recall': {
      const after = value.after === undefined ? undefined : record(value.after);
      return {
        action: value.action, project: value.projectId === undefined ? null : id(value.projectId),
        after: after && { project: id(after.project), key: id(after.key) }
      };
    }
    case 'status':
      return { action: value.action, project: value.projectId === undefined ? null : id(value.projectId), before: position(value.before) ?? null };
    default:
      throw new Error('Expected launch, send, read, remember, recall, or status');
  }
}

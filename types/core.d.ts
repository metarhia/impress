import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Context, ProtectionPolicy, ServerHandler } from 'metacom';
import type { Access, CallTarget } from './procedure';

export type { Context, Client } from 'metacom';
export * from './procedure';

export interface Task {
  name: string;
  every: string;
  args: object;
  run: string;
}

// A task without an interval, such as 'Thu 10:30', runs once. If the
// queue refuses it, it stays due across retries and restarts
export interface Scheduler {
  // The task id, or an empty string if scheduling or saving failed
  add(task: Task): Promise<string>;
  // Also cancels a task waiting for a place in the queue
  remove(id: string): Promise<void>;
  stop(name?: string): Promise<void>;
}

export interface InvokeTarget {
  method: string;
  args: object;
  exclusive?: boolean;
}

export interface StaticFile {
  data: Buffer | null;
  stat: object | null;
}

export interface StaticFindResult extends StaticFile {
  code: number;
}

export interface Static {
  name: string;
  path: string;
  files: Map<string, StaticFile>;
  get(name: string): StaticFile | undefined;
  find(path: string, code?: number): StaticFindResult;
  serve(url: string, req: IncomingMessage, res: ServerResponse): Promise<void>;
  load(targetPath?: string): Promise<void>;
  delete(filePath: string): void;
  change(filePath: string): Promise<void>;
}

export interface Schemas {
  model: object;
  get(name: string): unknown;
  load(targetPath?: string): Promise<void>;
  delete(filePath: string): void;
  change(filePath: string): Promise<void>;
}

export interface Listener {
  (...args: Array<unknown>): void;
}

export type ServiceMethod = ServerHandler;

export interface ServiceOptions {
  access?: Access;
  protect?: boolean;
}

// Key of the client limits for a call, such as the account of a signed-in
// person. Undefined or an empty string count the call by its address
export type LimitKey = (context: Context) => string | undefined;

// Decides whether a call of a client may run: nothing lets it run, an error
// is its answer. Runs after admission, before the arguments are checked
export type Guard = (
  context: Context,
  target: CallTarget,
  args: unknown,
) => Error | null | undefined | Promise<Error | null | undefined>;

export type ProtectionKeys = Pick<ProtectionPolicy, 'trusted' | 'verify'> & {
  identity?: NonNullable<ProtectionPolicy['identity']>;
};

export interface Application extends EventEmitter {
  // server: this thread serves the application, so register and
  // setProtection work here; false on pool workers and balancers
  worker: { id: string; owner: boolean; server: boolean };
  server: { host: string; port: number; protocol: string };
  resources: Static;
  schemas: Schemas;
  scheduler: Scheduler;
  // An unversioned unit uses its highest version with methods
  introspect: (units: Array<string>) => Promise<object>;
  invoke: (target: InvokeTarget) => Promise<unknown>;
  register(
    unit: string,
    methods: Record<string, ServiceMethod>,
    options?: ServiceOptions,
  ): () => void;
  // Only in a start hook, before the application server exists
  setProtection(keys: ProtectionKeys): void;
  setLimitKey(keyOf: LimitKey): void;
  // One guard per application, a second call throws
  setGuard(guard: Guard): void;
  on(event: 'loading', listener: Listener): this;
  once(event: 'loading', listener: Listener): this;
  on(event: 'loaded', listener: Listener): this;
  once(event: 'loaded', listener: Listener): this;
  on(event: 'started', listener: Listener): this;
  once(event: 'started', listener: Listener): this;
  on(event: 'ready', listener: Listener): this;
  once(event: 'ready', listener: Listener): this;
}

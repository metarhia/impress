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
  // A function in lib, domain, db, bus or api, such as 'lib.reports.daily'
  run: string;
}

// A one-time task refused by the queue or worker pool stays due across
// retries and restarts. An interval task waits for the next interval
export interface Scheduler {
  // The task id, or an empty string if scheduling or saving failed
  add(task: Task): Promise<string>;
  // Also cancels a task waiting for a queue slot or a worker
  remove(id: string): Promise<void>;
  stop(name?: string): Promise<void>;
}

export interface InvokeTarget {
  // As in run of a task
  method: string;
  args: object;
  // Runs alone on its worker, after the jobs that run there have ended
  exclusive?: boolean;
}

export interface ProviderTarget {
  // The package of the protocol provider, as in dependencies
  name: string;
  // An own function of its handler except connection, datagram and stop
  method: string;
  // Its only argument, data that v8.serialize takes, up to 32 MiB of it
  args?: unknown;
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

// A non-empty key is used as given. Otherwise calls count by IPv4 address
// (including IPv4-mapped IPv6) or by IPv6 /64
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
  // An unversioned unit uses its highest version with methods. Takes up to
  // 64 names, a longer list is refused with 400
  introspect: (units: Array<string>) => Promise<object>;
  // Rejects with ENOTHREAD if the pool cannot supply a worker
  invoke: (target: InvokeTarget) => Promise<unknown>;
  // Calls the method in every thread that runs the provider, in each one after
  // the calls before it. The last args that no thread has refused are kept for
  // threads that start later, so pass the whole state. Rejects with
  // EPROVIDER when it is refused, with ETIMEOUT when a thread does not answer
  callProviders: (target: ProviderTarget) => Promise<void>;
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

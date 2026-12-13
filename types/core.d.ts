import { EventEmitter } from 'node:events';

import { Access } from './procedure';

export * from './procedure';

export interface Task {
  name: string;
  every: string;
  args: object;
  run: string;
}

export interface Scheduler {
  add(task: Task): Promise<string>;
  remove(id: string): void;
  stop(name: string): void;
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
  get(name: string): unknown;
  compress(filePath: string): Promise<Buffer>;
  find(path: string, code?: number): StaticFindResult;
  serve(url: string, transport: object): Promise<void>;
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

export interface Context {
  client: Client;
  signal: AbortSignal;
  token?: string;
  session?: object;
}

export interface Client {
  ip: string;
  session?: object;
  emit(name: string, data: object): void;
}

export type ServiceMethod = (args: any, context: Context) => unknown;

export interface ServiceOptions {
  access?: Access;
}

export interface Application extends EventEmitter {
  worker: { id: string; owner: boolean; server: boolean };
  server: { host: string; port: number; protocol: string };
  resources: Static;
  schemas: Schemas;
  scheduler: Scheduler;
  mode: string;
  introspect: (units: Array<string>) => Promise<object>;
  invoke: (target: InvokeTarget) => Promise<unknown>;
  register(
    unit: string,
    methods: Record<string, ServiceMethod>,
    options?: ServiceOptions,
  ): () => void;
  on(event: 'loading', listener: Listener): this;
  once(event: 'loading', listener: Listener): this;
  on(event: 'loaded', listener: Listener): this;
  once(event: 'loaded', listener: Listener): this;
  on(event: 'started', listener: Listener): this;
  once(event: 'started', listener: Listener): this;
  on(event: 'ready', listener: Listener): this;
  once(event: 'ready', listener: Listener): this;
}

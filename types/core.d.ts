import { EventEmitter } from 'node:events';

import type {
  EndpointIdentity,
  EndpointIdentitySource,
  EndpointKey,
  Protection,
} from 'metacom';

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
  // Protection of the connection of the call. Authorize by
  // protection.endpoint.peer only calls with sealed true
  protection: Protection;
  // The call arrived sealed in the endpoint session of its connection
  sealed: boolean;
  // Bytes bound to the endpoint session of the connection of the call, see
  // Metacom exportBinding. Rejects with EPROTECTION without a session and
  // for a context without a client
  exportBinding(label: string, context?: Uint8Array): Promise<Uint8Array>;
  token?: string;
  session?: object;
}

export interface Client {
  ip: string;
  session?: object;
  // The same as context.exportBinding, for the connection of the client
  exportBinding(label: string, context?: Uint8Array): Promise<Uint8Array>;
  emit(name: string, data: object): void;
}

export type ServiceMethod = (args: any, context: Context) => unknown;

export interface ServiceOptions {
  access?: Access;
  protect?: boolean;
}

// Keys and callbacks of the endpoint session of the application server
export interface ProtectionKeys {
  // An identity with a privateKey is checked against its publicKey, whose
  // key must be extractable; a function is asked at every handshake
  identity?: EndpointIdentity | EndpointIdentitySource | null;
  trusted?: ReadonlyArray<string | CryptoKey>;
  verify?: (peer: EndpointKey) => boolean | Promise<boolean>;
}

export interface Application extends EventEmitter {
  // server: this thread serves the application, so register and
  // setProtection work here; false on pool workers and balancers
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
  // Only in a start hook, before the application server exists
  setProtection(keys: ProtectionKeys): void;
  on(event: 'loading', listener: Listener): this;
  once(event: 'loading', listener: Listener): this;
  on(event: 'loaded', listener: Listener): this;
  once(event: 'loaded', listener: Listener): this;
  on(event: 'started', listener: Listener): this;
  once(event: 'started', listener: Listener): this;
  on(event: 'ready', listener: Listener): this;
  once(event: 'ready', listener: Listener): this;
}

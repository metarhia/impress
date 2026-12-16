export interface LogConfig {
  keepDays: number;
  writeInterval: number;
  writeBuffer: number;
  toFile: Array<string>;
  toStdout: Array<string>;
  json?: boolean;
}

export interface ScaleConfig {
  cloud: string;
  server: string;
  instance: 'standalone' | 'controller' | 'server';
  token: string;
  gc: number;
}

export type Protocol =
  'http/1.1' | 'h2' | 'stun.turn' | 'stun.nat-discovery' | (string & {});

export type Transport = 'tcp' | 'udp';

export interface ServerGroup {
  host?: string;
  ports: Array<number | Array<number>>;
  transports?: Array<Transport>;
  protocols: Array<Protocol>;
  tls?: boolean;
  domains?: Array<string>;
  application?: boolean;
  owner?: boolean;
  balance?: string;
  redirect?: string;
  nagle?: boolean;
  timeouts?: NetworkConfig['timeouts'];
  queue?: NetworkConfig['queue'];
  cors?: {
    origin?: string;
  };
}

export interface ServerConfig {
  [name: string]: ServerGroup;
}

export interface NetworkConfig {
  nagle: boolean;
  timeouts: {
    bind: number;
    // Default execution limit of API and service methods, 408 after it
    request: number;
  };
  queue: {
    concurrency: number;
    size: number;
    timeout: number;
  };
}

export interface ServiceLimits {
  timeout?: number;
  client?: number;
  queue?: NetworkConfig['queue'];
}

export interface UnitLimits extends ServiceLimits {
  methods?: { [name: string]: ServiceLimits };
}

export interface ServicesConfig extends ServiceLimits {
  grace?: number;
  units?: { [name: string]: UnitLimits };
}

export interface ProtectionConfig {
  session?: 'off' | 'auto' | 'required';
  requireKey?: boolean;
  names?: Array<string>;
  protect?: Array<string>;
  timeout?: number;
}

export interface LifecycleConfig {
  start: number;
  stop: number;
  watch: number;
  test: number;
}

export interface SchedulerConfig {
  concurrency?: number;
  size?: number;
  timeout?: number;
}

export interface WorkersConfig {
  pool: number;
  wait: number;
  timeout: number;
}

export interface CacheConfig {
  size?: string;
  maxFileSize?: string;
  avoid?: Array<string>;
}

export interface SessionsConfig {
  sid: string;
  characters: string;
  length: number;
  secret: string;
  regenerate: number;
  // Milliseconds since the last use, 0 keeps sessions forever
  expire: number;
  persistent: boolean;
  limits: {
    ip: number;
    user: number;
  };
}

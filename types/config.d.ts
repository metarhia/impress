export interface LogConfig {
  keepDays: number;
  writeInterval: number;
  writeBuffer: number;
  toFile: Array<string>;
  toStdout: Array<string>;
  json?: boolean;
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
  // Addresses and subnets of HTTP proxies whose X-Forwarded-For gives
  // the visitor's address, such as '127.0.0.1' or '10.0.0.0/8'
  trustedProxies?: Array<string>;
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
  // Calls in flight per visitor: the key named by application.setLimitKey
  // or the address. The section's value also covers API files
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
  // The first application's limit in milliseconds covers all applications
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
  // Larger files of static are read from the disk for each request
  maxFileSize?: string;
}

export interface SessionsConfig {
  characters: string;
  length: number;
  secret: string;
  // Milliseconds since the last use, 0 keeps sessions until deleted
  expire: number;
}

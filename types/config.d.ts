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
    // One origin as a browser sends it, in lower case, or '*', the default
    origin?: string;
  };
  // Origins of pages that may open a WebSocket or call over HTTP, ['*'] for
  // any. Without it a WebSocket is open to cors.origin, or to any when that is
  // not set or is '*', and HTTP to any
  origins?: Array<string>;
  // Addresses and subnets of HTTP proxies whose X-Forwarded-For gives
  // the visitor's address, such as '127.0.0.1' or '10.0.0.0/8'
  trustedProxies?: Array<string>;
  // Limits of Metacom, which has the defaults. Bytes of an HTTP body
  maxBodySize?: number;
  // The same for a request without the cookie of a session that is in the
  // memory of the process, 256 KiB by default
  maxInitialBodySize?: number;
  // Bytes of any WebSocket message, 16 MiB by default
  maxMessageSize?: number;
  // Bytes of a WebSocket text message
  maxTextSize?: number;
  // The same before the client has a session
  maxInitialTextSize?: number;
  // Bytes of a binary WebSocket message before the client has a session,
  // 1 MiB by default
  maxInitialBinarySize?: number;
  // Bytes of uploads that no method has taken yet from a client without a
  // session, 4 MiB by default
  maxInitialUnclaimedBytes?: number;
  // Milliseconds in which a WebSocket message that has begun has to end or to
  // bring 64 KiB more. Output that waits has to move by 1 MiB, or all of it,
  // in each 16 of them
  messageTimeout?: number;
  // Calls in flight of one connection
  maxCalls?: number;
  // Packets that break the protocol before the connection is closed
  maxMalformedPackets?: number;
  // Requests for static files that one HTTP/1 connection may send ahead,
  // 16 by default, at least 2; one more closes it
  maxPipelined?: number;
  // Requests of one HTTP/2 connection without a whole reply, 100 by default.
  // The client is told and lets the next ones wait
  maxConcurrentStreams?: number;
  // Open TCP connections of one thread on all its ports, one more is closed
  // at once. No limit by default
  maxConnections?: number;
}

export interface ServerConfig {
  [name: string]: ServerGroup;
}

export interface NetworkConfig {
  nagle: boolean;
  timeouts: {
    bind: number;
    // Default execution limit of API and service methods, after it the client
    // gets the code 408, over HTTP with the status 504
    request: number;
    // Ends an HTTP/1 connection or an HTTP/2 stream that takes nothing of its
    // replies with static files for so long, at the latest after the double.
    // 30000 by default, zero switches it off
    send?: number;
  };
  queue: {
    concurrency: number;
    size: number;
    // Zero refuses a call at once when all slots are busy
    timeout: number;
  };
}

export interface ServiceLimits {
  timeout?: number;
  // Calls in flight per key named by application.setLimitKey, IPv4 address
  // or IPv6 /64. The section's value also covers API files, it is 256 by
  // default and 0 switches it off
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
  // At least 16 different ones
  characters: string;
  // At least 36
  length: number;
  secret: string;
  // Milliseconds since the last use, 0 keeps sessions until deleted
  expire: number;
}

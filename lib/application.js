'use strict';

const { ipNetwork, errorToLog } = require('metautil');

const { node, npm, metarhia, wt } = require('./deps.js');
const { threadId, workerData } = wt;
const { Error, DomainError, delay } = metarhia.metautil;
const { EventEmitter } = node.events;
const { Server, Listener } = metarhia.metacom;
const { Balancer } = require('./balancer.js');
const { DirectoryWatcher } = metarhia.metawatch;
const { Api } = require('./api.js');
const { Procedure } = require('./procedure.js');
const { createQueue } = require('./queue.js');
const { callLimit } = require('./pool.js');
const { Calls, unavailable } = require('./calls.js');
const { Services } = require('./services.js');
const { Code } = require('./code.js');
const { Static } = require('./static.js');
const { Cert } = require('./cert.js');
const { Schemas } = require('./schemas.js');
const scheduler = require('./scheduler.js');
const { peer } = require('./link.js');
const { splitName, isListed, readProtection } = require('./protection.js');
const auth = require('./auth.js');

// The application object of the sandbox, its fields are set once here
const UserApplication = class Application extends EventEmitter {
  constructor(fields) {
    super();
    Object.assign(this, fields);
  }
};

const { COMMON_CONTEXT } = metarhia.metavm;
const ERRORS = { Error, DomainError };
const NAMESPACES = { node, npm, metarhia, process };
const SANDBOX = { ...COMMON_CONTEXT, ...ERRORS, ...NAMESPACES };

const ERR_INIT = 'Can not initialize an Application';
const ERR_TEST = 'Application tests failed';
const TEST_DELAY = 100;
const CODE_PLACES = ['lib', 'db', 'bus', 'domain'];

// Names that one discovery call may list, each up to this long
const MAX_UNITS = 64;
const MAX_UNIT_NAME = 1024;

const isUnitName = (unit) =>
  typeof unit === 'string' && unit.length <= MAX_UNIT_NAME;

const unitList = {
  type: 'scalar',
  validate: (units) => {
    const isList = Array.isArray(units) && units.length <= MAX_UNITS;
    if (isList && units.every(isUnitName)) return true;
    return `expected up to ${MAX_UNITS} unit names`;
  },
};

const terminate = (code) => {
  const sent = peer.call('thread', 'terminate', { code });
  return sent.catch(() => undefined);
};

class Application extends EventEmitter {
  constructor() {
    super();
    this.kind = workerData.kind;
    // The planned thread, empty on workers of the pool
    this.thread = workerData.thread ?? {};
    this.logCert = workerData.logCert;
    this.initialization = true;
    this.finalization = false;
    this.root = workerData.root;
    this.path = workerData.path;
    this.test = { passed: 0, failed: 0 };
    this.mode = process.env.MODE || 'prod';

    this.schemas = new Schemas('schemas', this);
    const { maxPipelined, timeouts } = this.thread;
    const sendTimeout = timeouts?.send;
    this.static = new Static('static', this, { maxPipelined, sendTimeout });
    this.cert = new Cert('cert', this);
    // Application code reads resources from memory, whatever their size
    this.resources = new Static('resources', this, {
      maxFileSize: Infinity,
      isServed: false,
    });
    this.api = new Api('api', this);
    this.lib = new Code('lib', this);
    this.db = new Code('db', this);
    this.bus = new Code('bus', this);
    this.domain = new Code('domain', this);

    this.services = new Services(this);
    this.sandbox = null;
    this.discovery = null;
    this.calls = new Calls();
    this.starts = [];
    this.tests = [];
    this.config = null;
    this.logger = null;
    this.console = null;
    this.auth = null;
    this.watcher = null;
    this.semaphore = null;
    this.timeouts = null;
    this.server = null;
    this.protection = null;
    this.listener = null;
    this.providers = [];
    this.keyOf = null;
    this.guard = null;
  }

  absolute(relative) {
    return node.path.join(this.path, relative);
  }

  // Errors of loading code keep the lines of source that they show
  async parallel(promises, errorMessage = ERR_INIT) {
    const results = await Promise.allSettled(promises);
    const errors = results.filter((result) => result.status === 'rejected');
    if (errors.length === 0) return;
    for (let i = 0; i < errors.length; i++) {
      this.console.error(errors[i].reason);
    }
    throw new Error(errorMessage);
  }

  async load() {
    const { thread } = this;
    const isServer = this.#hasServer();
    if (this.kind !== 'worker' && !isServer) {
      if (thread.tls) {
        this.startWatch();
        await this.cert.load();
      }
      await this.start();
      return;
    }
    const { network } = this.config;
    this.semaphore = createQueue(thread.queue ?? network.queue);
    this.timeouts = thread.timeouts ?? network.timeouts;
    this.startWatch();
    this.createSandbox();
    this.sandbox.application.emit('loading');
    const loading = [this.#loadOptional(this.resources), this.#loadCode()];
    // Pool workers have no listener to serve files and certificates
    if (isServer) {
      loading.push(this.#loadOptional(this.static), this.cert.load());
    }
    await this.parallel(loading);
    await this.#runStarts();
    await this.#loadOptional(this.api);
    this.sandbox.application.emit('loaded');
    await this.start();
  }

  // Any file of the shared code can install the guard or open the storage,
  // so a broken one stops the start. The places still load to the end, one
  // after another, and one start reports every broken file.
  async #loadCode() {
    const places = [];
    const load = async (place) => {
      const loading = place.load();
      places.push(loading);
      await Promise.allSettled([loading]);
    };
    await load(this.schemas);
    this.sandbox.schemas = this.schemas.model;
    for (const name of CODE_PLACES) await load(this[name]);
    await this.parallel(places, 'Can not load the application code');
  }

  // All hooks run at once, execute logs each one that fails
  async #runStarts() {
    const hooks = this.starts.map((start) => this.execute(start));
    this.starts = [];
    const results = await Promise.allSettled(hooks);
    const isFailed = results.some((result) => result.status === 'rejected');
    if (isFailed) throw new Error(ERR_INIT);
  }

  // A broken API method or data file is logged and unavailable, the rest of
  // the application works without it
  async #loadOptional(place) {
    await place.load().catch((error) => {
      this.console.error(error.message);
    });
  }

  async start() {
    const { sandbox, config, mode, kind, thread } = this;
    if (sandbox?.api.auth) {
      const provider = sandbox.api.auth.provider || auth(config.sessions);
      this.auth = provider;
      sandbox.api.auth.provider = provider;
    }
    if (kind === 'balancer') await this.#listenBalancers(thread);
    else if (kind === 'server') await this.#listenServers(thread);
    this.initialization = false;
    if (sandbox) sandbox.application.emit('started');
    const shouldRunTests = mode === 'test' && thread.runTests;
    if (shouldRunTests) this.runTests();
  }

  async runTests() {
    const { test, tests, config, console } = this;
    const timer = setTimeout(() => {
      console.error('🔴 Test execution timed out');
      terminate(1);
    }, config.lifecycle.test);
    await node.events.once(this, 'ready');
    const cases = tests.map((item) => node.test(item.name, item.run));
    await this.parallel(cases, ERR_TEST);
    await metarhia.metautil.delay(TEST_DELAY);
    clearTimeout(timer);
    const { passed, failed } = test;
    const msg = `Passed ${passed}, Failed: ${failed}`;
    if (failed > 0) console.error(`🔴 ${msg}`);
    else console.debug(`🟢 ${msg}`);
    const code = failed === 0 ? 0 : 1;
    terminate(code);
  }

  async shutdown() {
    this.finalization = true;
    const stop = this.config?.lifecycle.stop ?? 0;
    const deadline = performance.now() + stop;
    const grace = this.config?.services?.grace ?? Math.floor(stop / 2);
    if (this.watcher) {
      this.watcher.removeAllListeners();
      this.watcher.close();
    }
    await this.calls.close(grace);
    // A step that fails is logged and the next ones still run
    const attempt = async (step) => {
      try {
        await step();
      } catch (error) {
        this.console.error(errorToLog(error));
      }
    };
    // A wait for clients takes at most half of the time that is left, the
    // main process exits at the deadline and the stop hooks need the rest
    const half = () => {
      const remaining = deadline - performance.now();
      return Math.max(0, Math.floor(remaining / 2));
    };
    const { server, listener, providers, logger } = this;
    if (server) {
      await attempt(async () => {
        const drained = await server.drain(half());
        if (!drained) this.console.warn('Timed out sending RPC replies');
      });
    }
    if (listener) await attempt(() => listener.close());
    if (server) {
      await attempt(async () => {
        const closing = server.close().then(() => true);
        const closed = await Promise.race([closing, delay(half())]);
        if (!closed) this.console.warn('Timed out closing connections');
      });
    }
    await this.domain.stop();
    await this.db.stop();
    await this.lib.stop();
    const stopping = providers.map((item) => attempt(() => item.stop()));
    await Promise.all(stopping);
    if (logger) await logger.close();
  }

  #providerContext(thread, item) {
    const group = thread.group;
    const index = item.index;
    const count = item.count;
    return {
      console: this.console,
      mode: this.mode,
      protocols: thread.protocols,
      thread: { group, index, count },
    };
  }

  async #startProviders(thread, handlers) {
    const listed = thread.providers;
    const from = node.path.join(this.root, 'package.json');
    const load = node.module.createRequire(from);
    for (let i = 0; i < listed.length; i++) {
      const item = listed[i];
      const provider = load(item.name);
      const section = this.config[item.name];
      const options = section ?? {};
      const context = this.#providerContext(thread, item);
      const handler = await provider.start(options, context);
      this.providers.push(handler);
      const ids = item.protocols;
      for (let j = 0; j < ids.length; j++) handlers[ids[j]] = handler;
    }
  }

  async #openApplication(thread) {
    const { Context, Session } = metarhia.metacom;
    if (
      typeof Context?.prototype?.exportBinding !== 'function' ||
      typeof Server.prototype.prepare !== 'function' ||
      typeof Server.prototype.drain !== 'function' ||
      typeof Session?.prototype?.revoke !== 'function'
    ) {
      throw new Error(
        'Metacom needs endpoint sessions, prepare(), drain() and revoke()',
      );
    }
    const protect = (name) => this.isProtected(name);
    const section = this.config.protection;
    const policy = { ...section, ...this.protection, protect };
    const options = {
      host: thread.host,
      protocol: 'http',
      nagle: thread.nagle,
      timeouts: thread.timeouts,
      cors: thread.cors,
      origins: thread.origins,
      trustedProxies: thread.trustedProxies,
      protection: policy,
      ...thread.limits,
    };
    const server = new Server(this, options);
    this.server = server;
    await server.prepare();
    // Metacom emits request for every request that is not an API call
    const serve = ({ req, res, source }) =>
      this.static.serve(req.url, req, res, source);
    server.on('request', serve);
    return server;
  }

  async #listenServers(thread) {
    const handlers = {};
    await this.#startProviders(thread, handlers);
    if (thread.application) {
      const server = await this.#openApplication(thread);
      handlers['http/1.1'] = server;
      handlers.h2 = server;
    }
    await this.#listen(thread, handlers);
  }

  // Balance and redirect groups answer with a redirect only
  async #listenBalancers(thread) {
    const { redirect, cors, domains } = thread;
    const options = { ...thread.target, redirect, cors, domains };
    const balancer = new Balancer(options);
    const handlers = { 'http/1.1': balancer, h2: balancer };
    await this.#listen(thread, handlers);
  }

  async #listen(thread, handlers) {
    const secureContext = (servername) => this.cert.contextFor(servername);
    const listener = new Listener({
      host: thread.host,
      ports: thread.ports,
      transports: thread.transports,
      protocols: thread.protocols,
      tls: thread.tls,
      domains: thread.domains,
      secureContext,
      handlers,
      nagle: thread.nagle,
      timeouts: thread.timeouts,
      maxConcurrentStreams: thread.maxConcurrentStreams,
      maxConnections: thread.maxConnections,
      console: this.console,
    });
    await listener.listen();
    this.listener = listener;
    const ports = thread.ports;
    for (let i = 0; i < ports.length; i++) {
      this.console.info(`Listen port ${ports[i]}`);
    }
  }

  createSandbox() {
    const { config, console, resources, schemas, thread } = this;
    const host = thread.host ?? '';
    const port = thread.ports?.[0];
    const protocol = thread.tls ? 'https' : 'http';
    const owner = thread.owner === true;
    const worker = { id: `W${threadId}`, owner, server: this.#hasServer() };
    const server = { host, port, protocol };
    const introspect = async (units) => this.introspect(units);
    const register = (unit, methods, options) =>
      this.register(unit, methods, options);
    const setProtection = (options) => this.setProtection(options);
    const setLimitKey = (keyOf) => this.setLimitKey(keyOf);
    const setGuard = (guard) => this.setGuard(guard);
    const invoke = ({ method, args, exclusive = false }) => {
      const { wait, timeout } = config.workers;
      const limit = callLimit(timeout, wait);
      return peer.call('pool', 'invoke', { method, args, exclusive }, limit);
    };
    const application = new UserApplication({
      worker,
      server,
      resources,
      schemas,
      scheduler,
      introspect,
      register,
      setProtection,
      setLimitKey,
      setGuard,
      invoke,
    });
    const sandbox = { ...SANDBOX, console, application, config };
    sandbox.api = Object.create(null);
    for (const name of CODE_PLACES) sandbox[name] = this[name].tree;
    this.sandbox = metarhia.metavm.createContext(sandbox);
  }

  #hasServer() {
    return this.kind === 'server' && Boolean(this.thread.application);
  }

  #checkServer() {
    if (!this.#hasServer()) {
      throw new Error('Application has no server on this thread');
    }
    if (this.finalization) throw unavailable();
  }

  register(unit, methods, options = {}) {
    this.#checkServer();
    return this.services.register(unit, methods, options);
  }

  // Keys and callbacks of the endpoint session, given in a start hook,
  // before the Server that uses them exists
  setProtection(options) {
    this.#checkServer();
    if (this.server) {
      throw new Error('Protection can be set only before the server exists');
    }
    if (this.protection) throw new Error('Protection is already set');
    this.protection = readProtection(options);
  }

  // Names the key of client limits, such as the account of a signed-in person
  setLimitKey(keyOf) {
    if (typeof keyOf !== 'function') {
      throw new TypeError('Expected a function that names the key');
    }
    this.keyOf = keyOf;
  }

  // One check of the application for every call of a client, see guarded
  // in lib/procedure.js. A second guard would silently drop the first
  setGuard(guard) {
    if (typeof guard !== 'function') {
      throw new TypeError('Expected a guard function');
    }
    if (this.guard) throw new Error('Guard is already set');
    this.guard = guard;
  }

  // Without a name from the application: an IPv4 address or an IPv6 /64
  limitKey(context) {
    const named = this.keyOf ? this.keyOf(context) : undefined;
    if (typeof named === 'string' && named !== '') return named;
    return ipNetwork(context.client.source ?? '');
  }

  // Selection of the server: what config/protection.js lists and the
  // methods registered with protect. Metacom asks it for every name,
  // system/introspect included, and protects all it does not answer false
  isProtected(name) {
    const { unit, method } = splitName(name);
    if (isListed(this.config, unit, method)) return true;
    return this.services.get(unit, method)?.protect === true;
  }

  getMethod(name, ver, methodName) {
    const found =
      this.services.get(name, methodName) ??
      this.api.getMethod(name, ver, methodName);
    if (found) return found;
    if (name !== 'system' || methodName !== 'introspect') return null;
    // Apply the API queue, deadline and shutdown rules to discovery.
    if (!this.discovery) {
      const method = async (units) => this.introspect(units);
      const script = () => ({ access: 'public', parameters: unitList, method });
      const discovery = new Procedure(script, 'method', this);
      this.discovery = discovery.assign('system', 'introspect');
    }
    return this.discovery;
  }

  async execute(method, receiver) {
    try {
      return await method.call(receiver);
    } catch (error) {
      const text = errorToLog(error);
      this.console.error(`Failed to execute method: ${text}`);
      throw error;
    }
  }

  #resolvePlace(filePath) {
    const relPath = filePath.substring(this.path.length + 1);
    const sepIndex = relPath.indexOf(node.path.sep);
    const place = relPath.substring(0, sepIndex);
    return { relPath, target: this[place] };
  }

  startWatch() {
    const timeout = this.config.lifecycle.watch;
    const log = (place) =>
      place === this.cert ? this.logCert : workerData.logCode;
    this.watcher = new DirectoryWatcher({ timeout });
    const logError = (error) => {
      this.console.error(error.stack);
    };

    this.watcher.on('change', (filePath) => {
      const { relPath, target } = this.#resolvePlace(filePath);
      if (!target) return;
      node.fs.stat(filePath, (error, stat) => {
        if (error) return;
        if (stat.isDirectory()) {
          return void target.load(filePath).catch(logError);
        }
        if (log(target)) this.console.debug(`Reload: /${relPath}`);
        target.change(filePath).catch((error) => {
          // The file is gone again, its delete event follows
          if (error.code === 'ENOENT' && error.path === filePath) return;
          logError(error);
        });
      });
    });

    this.watcher.on('delete', (filePath) => {
      const { relPath, target } = this.#resolvePlace(filePath);
      if (!target) return;
      target.delete(filePath);
      if (log(target)) this.console.debug(`Deleted: /${relPath}`);
    });
  }

  // Names of the same unit and version are answered once, by the first one
  introspect(units) {
    const intro = {};
    if (!Array.isArray(units)) return intro;
    if (units.length > MAX_UNITS) {
      throw new Error(`Expected up to ${MAX_UNITS} units`, { code: 400 });
    }
    const described = new Set();
    for (const unit of units) {
      if (typeof unit !== 'string') continue;
      const [name, ver = '*'] = unit.split('.', 2);
      const key = `${name}.${ver}`;
      if (described.has(key)) continue;
      described.add(key);
      const files = this.api.signatures(name, ver);
      const signatures = { ...files, ...this.services.signatures(name) };
      if (Object.keys(signatures).length) intro[unit] = signatures;
    }
    return intro;
  }
}

module.exports = new Application();

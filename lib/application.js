'use strict';

const { node, npm, metarhia, wt } = require('./deps.js');
const { threadId, workerData } = wt;
const { Error, DomainError } = metarhia.metautil;
const { EventEmitter } = node.events;
const { Server, Listener } = metarhia.metacom;
const { Balancer } = require('./balancer.js');
const { DirectoryWatcher } = metarhia.metawatch;
const { Api } = require('./api.js');
const { Procedure } = require('./procedure.js');
const { Queue } = require('./queue.js');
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
const CODE_PLACES = ['lib', 'db', 'bus', 'domain'];
const NETWORKS = new WeakMap();

// SocketAddress normalizes the spelling, including mapped IPv4 addresses
const ipv6Key = (source) => {
  if (!node.net.isIPv6(source)) return source;
  const options = { family: 'ipv6', address: source };
  const { address } = new node.net.SocketAddress(options);
  if (address.startsWith('::ffff:') && address.includes('.')) {
    return address.slice(7);
  }
  const [head, tail] = address.split('::');
  const groups = head ? head.split(':') : [];
  if (groups.length < 4) {
    const end = tail ? tail.split(':') : [];
    while (groups.length + end.length < 8) groups.push('0');
    groups.push(...end);
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
};

const terminate = (code) => {
  const sent = peer.call('thread', 'terminate', { code });
  return sent.catch(() => undefined);
};

class Application extends EventEmitter {
  constructor() {
    super();
    this.kind = workerData.kind;
    this.initialization = true;
    this.finalization = false;
    this.root = workerData.root;
    this.path = workerData.path;
    this.test = { passed: 0, failed: 0, reported: 0 };
    this.mode = process.env.MODE || 'prod';

    this.schemas = new Schemas('schemas', this);
    this.static = new Static('static', this);
    this.cert = new Cert('cert', this);
    // Application code reads resources from memory, whatever their size
    this.resources = new Static('resources', this, { maxFileSize: Infinity });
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
    const thread = workerData.thread;
    const isServer = this.#hasServer();
    if (this.kind !== 'worker' && !isServer) {
      if (thread?.tls) {
        this.startWatch();
        await this.cert.load();
      }
      await this.start();
      return;
    }
    const { network } = this.config;
    this.semaphore = new Queue(thread?.queue ?? network.queue);
    this.timeouts = thread?.timeouts ?? network.timeouts;
    this.startWatch();
    this.createSandbox();
    this.sandbox.application.emit('loading');
    const loadCode = async () => {
      await this.schemas.load();
      this.sandbox.schemas = this.schemas.model;
      for (const name of CODE_PLACES) await this[name].load();
    };
    const loading = [this.resources.load(), loadCode()];
    // Pool workers have no listener to serve files and certificates
    if (isServer) loading.push(this.static.load(), this.cert.load());
    await this.parallel(loading);
    await this.parallel(this.starts.map((fn) => this.execute(fn)));
    this.starts = [];
    await this.api.load();
    this.sandbox.application.emit('loaded');
    await this.start();
  }

  async start() {
    const { sandbox, config, mode } = this;
    const thread = workerData.thread;
    const kind = this.kind;
    if (sandbox?.api.auth) {
      const provider = sandbox.api.auth.provider || auth(config.sessions);
      this.auth = provider;
      sandbox.api.auth.provider = provider;
    }
    if (kind === 'balancer') await this.#listenBalancers(thread);
    else if (kind === 'server') await this.#listenServers(thread);
    this.initialization = false;
    if (sandbox) sandbox.application.emit('started');
    const shouldRunTests = mode === 'test' && thread?.runTests;
    if (shouldRunTests) this.runTests();
  }

  // Tests may replace methods of the console, the lines of the run use
  // those of its start, as the reporter does. A result counts once the
  // reporter has it: the reporter emits reported for each top-level test.
  async runTests() {
    const { test, tests, config, console } = this;
    const debug = console.debug.bind(console);
    const error = console.error.bind(console);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      error('🔴 Test execution timed out');
      terminate(1);
    }, config.lifecycle.test);
    await node.events.once(this, 'ready');
    const cases = tests.map((item) => node.test(item.name, item.run));
    await this.parallel(cases, ERR_TEST);
    while (test.reported < cases.length) {
      await node.events.once(this, 'reported');
    }
    clearTimeout(timer);
    if (timedOut) return;
    const { passed, failed } = test;
    const msg = `Passed ${passed}, Failed: ${failed}`;
    if (failed > 0) error(`🔴 ${msg}`);
    else debug(`🟢 ${msg}`);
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
    if (this.server) {
      const remaining = Math.max(0, Math.floor(deadline - performance.now()));
      try {
        const drained = await this.server.drain(remaining);
        if (!drained) this.console.warn('Timed out sending RPC replies');
      } catch (error) {
        this.console.error(error);
      }
    }
    if (this.listener) await this.listener.close();
    if (this.server) await this.server.close();
    await this.domain.stop();
    await this.db.stop();
    await this.lib.stop();
    await Promise.all(this.providers.map((provider) => provider.stop()));
    if (this.logger) await this.logger.close();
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
    const { Context } = metarhia.metacom;
    if (
      typeof Context?.prototype?.exportBinding !== 'function' ||
      typeof Server.prototype.prepare !== 'function' ||
      typeof Server.prototype.drain !== 'function'
    ) {
      throw new Error('Metacom needs endpoint sessions, prepare() and drain()');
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
      trustedProxies: thread.trustedProxies,
      protection: policy,
    };
    const server = new Server(this, options);
    this.server = server;
    await server.prepare();
    // Metacom emits request for every request that is not an API call
    const serve = ({ req, res }) => this.static.serve(req.url, req, res);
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
    const { redirect, cors } = thread;
    const balancer = new Balancer({ ...thread.target, redirect, cors });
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
    const { config, console, resources, schemas } = this;
    const thread = workerData.thread;
    const host = thread?.host ?? '';
    const port = thread?.ports?.[0];
    const protocol = thread?.tls ? 'https' : 'http';
    const owner = thread?.owner === true;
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

  #getUnit(name, ver) {
    const unit = this.api.collection[name];
    if (!unit) return null;
    const version = ver === '*' ? unit.default : parseInt(ver, 10);
    return { unit, version };
  }

  #hasServer() {
    const thread = workerData.thread;
    return this.kind === 'server' && Boolean(thread?.application);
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

  limitKey(context) {
    const named = this.keyOf ? this.keyOf(context) : undefined;
    if (typeof named === 'string' && named !== '') return named;
    const { client } = context;
    const source = client.source ?? '';
    if (!source.includes(':')) return source;
    const saved = NETWORKS.get(client);
    if (saved?.source === source) return saved.key;
    const key = ipv6Key(source);
    NETWORKS.set(client, { source, key });
    return key;
  }

  // Selection of the server: what config/protection.js lists and the
  // methods registered with protect. Metacom asks it for every name,
  // system/introspect included, and protects all it does not answer false
  isProtected(name) {
    const list = this.config?.protection?.protect;
    if (!list?.length && !this.services.units.size) return false;
    const { unit, method } = splitName(name);
    if (isListed(this.config, unit, method)) return true;
    const entry = method === '' ? null : this.services.get(unit, method);
    return entry?.protect === true;
  }

  getMethod(name, ver, methodName) {
    const registered = this.services.get(name, methodName);
    if (registered) return registered;
    const found = this.#getUnit(name, ver);
    const files = found?.unit[found.version];
    if (files && Object.hasOwn(files, methodName)) return files[methodName];
    if (name !== 'system' || methodName !== 'introspect') return null;
    // Apply the API queue, deadline and shutdown rules to discovery.
    if (!this.discovery) {
      const method = async (units) => this.introspect(units);
      const script = () => ({ access: 'public', method });
      this.discovery = new Procedure(script, 'method', this);
      const target = { unit: 'system', method: 'introspect' };
      this.discovery.target = Object.freeze(target);
    }
    return this.discovery;
  }

  async execute(method) {
    try {
      return await method();
    } catch (error) {
      const msg = `Failed to execute method: ${error?.message ?? error}`;
      this.console.error(msg, error?.stack);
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
        if (threadId === 1) this.console.debug(`Reload: /${relPath}`);
        return void target.change(filePath).catch(logError);
      });
    });

    this.watcher.on('delete', (filePath) => {
      const { relPath, target } = this.#resolvePlace(filePath);
      if (!target) return;
      target.delete(filePath);
      if (threadId === 1) this.console.debug(`Deleted: /${relPath}`);
    });
  }

  introspect(units) {
    const intro = {};
    if (!Array.isArray(units)) return intro;
    for (const unit of units) {
      if (typeof unit !== 'string') continue;
      const [name, ver = '*'] = unit.split('.');
      const found = this.#getUnit(name, ver);
      const files = found && this.api.signatures[`${name}.${found.version}`];
      const signatures = this.services.signatures(name, files);
      if (signatures) intro[unit] = signatures;
    }
    return intro;
  }
}

module.exports = new Application();

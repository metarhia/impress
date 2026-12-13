'use strict';

const { node, npm, metarhia, wt } = require('./deps.js');
const { threadId, workerData } = wt;
const { Error, DomainError, Semaphore } = metarhia.metautil;
const { isHashObject, getSignature } = metarhia.metautil;
const { EventEmitter } = node.events;
const { Server, Listener } = metarhia.metacom;
const { Balancer } = require('./balancer.js');
const { DirectoryWatcher } = metarhia.metawatch;
const { Api } = require('./api.js');
const { ServiceProcedure, ClientLimit } = require('./procedure.js');
const { Calls, unavailable } = require('./procedure.js');
const { Code } = require('./code.js');
const { Static } = require('./static.js');
const { Cert } = require('./cert.js');
const { Schemas } = require('./schemas.js');
const scheduler = require('./scheduler.js');
const { peer } = require('./link.js');
const { splitName, isListed, readProtection } = require('./protection.js');
const { checkGivenIdentity, createServerPolicy } = require('./protection.js');
const auth = require('./auth.js');

const UserApplication = class Application extends EventEmitter {
  constructor(record) {
    super();
    this.worker = record.worker;
    this.server = record.server;
    this.resources = record.resources;
    this.schemas = record.schemas;
    this.scheduler = record.scheduler;
    this.introspect = record.introspect;
    this.register = record.register;
    this.setProtection = record.setProtection;
    this.invoke = null;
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

const REGISTER_OPTIONS = ['access', 'protect'];

const checkOptions = (options) => {
  if (!isHashObject(options)) {
    throw new TypeError('Service options must be an object');
  }
  const keys = Object.keys(options);
  for (let i = 0; i < keys.length; i++) {
    if (REGISTER_OPTIONS.includes(keys[i])) continue;
    throw new TypeError(`Unknown service option: ${keys[i]}`);
  }
};

const checkProtect = (protect) => {
  if (typeof protect === 'boolean') return;
  throw new TypeError('Service protect must be a boolean');
};

const checkName = (name, kind) => {
  const isText = typeof name === 'string' && name !== '';
  const isPlain = isText && !name.includes('.') && !name.includes('/');
  if (isPlain) return;
  throw new TypeError(`Invalid ${kind} name: ${name}`);
};

const checkAccess = (access) => {
  if (typeof access === 'string' && access !== '') return;
  if (isHashObject(access)) return;
  throw new TypeError('Service access must be a string or an object');
};

const checkMethods = (methods) => {
  if (!isHashObject(methods)) {
    throw new TypeError('Service methods must be an object');
  }
  const names = Object.keys(methods);
  if (names.length === 0) throw new TypeError('Service methods are empty');
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    checkName(name, 'method');
    if (typeof methods[name] === 'function') continue;
    throw new TypeError(`Service method ${name} must be a function`);
  }
  return names;
};

const own = (object, key) => {
  const isOwn = object && Object.hasOwn(object, key);
  return isOwn ? object[key] : null;
};

const serviceLimits = (config, unit, name) => {
  const services = config.services ?? null;
  const unitConfig = own(own(services, 'units'), unit);
  const methodConfig = own(own(unitConfig, 'methods'), name);
  const request = config.network.timeouts.request;
  const timeout =
    methodConfig?.timeout ??
    unitConfig?.timeout ??
    services?.timeout ??
    request;
  const unitQueue = unitConfig?.queue ?? services?.queue ?? null;
  const methodQueue = methodConfig?.queue ?? null;
  const clients = [
    services?.client ?? null,
    unitConfig?.client ?? null,
    methodConfig?.client ?? null,
  ];
  return { timeout, unitQueue, methodQueue, clients };
};

const shutdownGrace = (config) => {
  if (!config) return 0;
  return config.services?.grace ?? Math.floor(config.lifecycle.stop / 2);
};

const mergeSignatures = (files, registered) => {
  const signatures = { ...files };
  for (const name of registered.keys()) {
    signatures[name] = getSignature(registered.get(name).handler);
  }
  return signatures;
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
    this.test = { passed: 0, failed: 0 };
    this.mode = process.env.MODE || 'prod';

    this.schemas = new Schemas('schemas', this);
    this.static = new Static('static', this);
    this.cert = new Cert('cert', this, { ext: ['pem', 'domains'] });
    this.resources = new Static('resources', this);
    this.api = new Api('api', this);
    this.lib = new Code('lib', this);
    this.db = new Code('db', this);
    this.bus = new Code('bus', this);
    this.domain = new Code('domain', this);

    this.units = new Map();
    this.queues = new Map();
    this.clients = new Map();
    this.calls = new Calls();
    this.starts = [];
    this.tests = [];
    this.config = null;
    this.logger = null;
    this.console = null;
    this.auth = null;
    this.watcher = null;
    this.semaphore = null;
    this.server = null;
    this.protection = null;
    this.listener = null;
    this.providers = [];
    this.servers = [];
    this.onStaticRequest = null;
    this.onWatchChange = null;
    this.onWatchDelete = null;
    this.onWatchBefore = null;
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

  async load({ invoke }) {
    const kind = this.kind;
    const thread = workerData.thread;
    const isWorker = kind === 'worker';
    const isServer = kind === 'server' && thread?.application;
    if (!isWorker && !isServer) {
      if (thread?.tls) {
        this.startWatch();
        await this.cert.load();
      }
      await this.start();
      return;
    }
    this.startWatch();
    this.createSandbox();
    this.sandbox.application.invoke = invoke;
    this.sandbox.application.emit('loading');
    await this.parallel([
      this.static.load(),
      this.resources.load(),
      this.cert.load(),
      (async () => {
        await this.schemas.load();
        for (const name of CODE_PLACES) await this[name].load();
      })(),
    ]);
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
    const network = config.network;
    const queue = thread?.queue || network.queue;
    this.semaphore = new Semaphore(queue);
    if (kind === 'balancer') await this.#listenBalancers(thread);
    else if (kind === 'server') await this.#listenServers(thread);
    this.initialization = false;
    if (sandbox) sandbox.application.emit('started');
    const shouldRunTests = mode === 'test' && thread?.runTests;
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
    if (this.watcher) {
      this.watcher.off('change', this.onWatchChange);
      this.watcher.off('delete', this.onWatchDelete);
      this.watcher.off('before', this.onWatchBefore);
      this.watcher.close();
    }
    await this.calls.drain(shutdownGrace(this.config));
    await this.calls.terminate();
    if (this.onStaticRequest) {
      this.server.httpServer.off('request', this.onStaticRequest);
    }
    if (this.listener) await this.listener.close();
    await Promise.all(this.servers.map((server) => server.close()));
    await this.domain.stop();
    await this.db.stop();
    await this.lib.stop();
    await Promise.all(this.providers.map((provider) => provider.stop()));
    if (this.logger) await this.logger.close();
  }

  #secureContext(servername) {
    return this.cert.contextFor(servername)?.creds ?? null;
  }

  #bindStatic(server) {
    this.onStaticRequest = (req, res) => {
      const isApi = req.url.startsWith('/api');
      if (!isApi) this.static.serve(req.url, req, res);
    };
    server.httpServer.on('request', this.onStaticRequest);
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
    const listed = thread.providers ?? [];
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

  // The identity of the server is checked after Metacom accepted its policy
  // and before the Listener opens a port, so no connection meets a key pair
  // that does not match
  async #openApplication(thread) {
    const protect = (name) => this.isProtected(name);
    const policy = createServerPolicy(
      this.config.protection,
      this.protection,
      protect,
    );
    const options = {
      host: thread.host,
      protocol: 'http',
      nagle: thread.nagle,
      timeouts: thread.timeouts,
      cors: thread.cors ?? undefined,
      protection: policy,
    };
    const server = new Server(this, options);
    this.server = server;
    await checkGivenIdentity(this.protection?.identity);
    this.#bindStatic(server);
    return server;
  }

  async #listenServers(thread) {
    const handlers = {};
    await this.#startProviders(thread, handlers);
    if (thread.application) {
      const server = await this.#openApplication(thread);
      handlers['http/1.1'] = server;
      handlers.h2 = server;
      this.servers = [server];
    }
    const secureContext = (servername) => this.#secureContext(servername);
    const listener = new Listener({
      host: thread.host,
      ports: thread.ports,
      transports: thread.transports,
      protocols: thread.protocols,
      tls: thread.tls,
      domains: thread.domains ?? [],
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

  async #listenBalancers(thread) {
    const target = thread.target;
    const targetPorts = target ? target.ports : [];
    const protocol = target ? target.protocol : 'http';
    const redirect = thread.redirect;
    const servers = [];
    const ownPorts = thread.ports;
    for (let i = 0; i < ownPorts.length; i++) {
      const port = ownPorts[i];
      const options = {
        host: thread.host,
        port,
        ports: targetPorts,
        protocol,
        redirect,
        cors: thread.cors ?? {},
        timeouts: thread.timeouts,
        nagle: thread.nagle,
      };
      const server = new Balancer(this, options);
      await server.listen();
      servers.push(server);
    }
    this.servers = servers;
    this.server = servers[0] || null;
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
    const record = {
      worker,
      server,
      resources,
      schemas,
      scheduler,
      introspect,
      register,
      setProtection,
    };
    const application = new UserApplication(record);
    const sandbox = { ...SANDBOX, console, application, config };
    sandbox.api = {};
    for (const name of CODE_PLACES) sandbox[name] = this[name].tree;
    sandbox.schemas = this.schemas.model;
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

  register(unit, methods, options = {}) {
    if (!this.#hasServer()) {
      throw new Error('Application has no server on this thread');
    }
    if (this.finalization) {
      throw unavailable();
    }
    checkName(unit, 'unit');
    checkOptions(options);
    const names = checkMethods(methods);
    const access = options.access ?? 'public';
    checkAccess(access);
    const { protect = false } = options;
    checkProtect(protect);
    const entries = new Map();
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const limits = this.#limits(unit, name);
      const handler = methods[name];
      const isSelected = protect || isListed(this.config, unit, name);
      const entry = new ServiceProcedure(
        handler,
        access,
        this,
        limits,
        isSelected,
      );
      entries.set(name, entry);
    }
    const registered = this.units.get(unit) ?? new Map();
    for (const name of entries.keys()) registered.set(name, entries.get(name));
    this.units.set(unit, registered);
    return () => this.#unregister(unit, entries);
  }

  // Keys and callbacks of the endpoint session, given in a start hook,
  // before the Server that uses them exists
  setProtection(options) {
    if (!this.#hasServer()) {
      throw new Error('Application has no server on this thread');
    }
    if (this.finalization) throw unavailable();
    if (this.server) {
      throw new Error('Protection can be set only before the server exists');
    }
    if (this.protection) throw new Error('Protection is already set');
    this.protection = readProtection(options);
  }

  // Selection of the server: what config/protection.js lists and the
  // methods registered with protect. Metacom asks it for every name,
  // system/introspect included, and protects all it does not answer false
  isProtected(name) {
    const { unit, method } = splitName(name);
    if (isListed(this.config, unit, method)) return true;
    const entry = method === '' ? null : this.units.get(unit)?.get(method);
    return entry?.protect === true;
  }

  #limits(unit, name) {
    const found = serviceLimits(this.config, unit, name);
    const unitQueue = this.#queue(unit, found.unitQueue);
    const methodQueue = this.#queue(`${unit}/${name}`, found.methodQueue);
    const queues = [unitQueue, methodQueue].filter(Boolean);
    const keys = ['', unit, `${unit}/${name}`];
    const limits = keys.map((key, i) =>
      this.#clientLimit(key, found.clients[i]),
    );
    const clients = limits.filter(Boolean);
    return { timeout: found.timeout || 0, queues, clients };
  }

  // Counters per scope, application (''), unit and method, live as long as
  // the application so every registration of a name shares them
  #clientLimit(key, limit) {
    if (!limit) return null;
    const known = this.clients.get(key);
    if (known) return known;
    const created = new ClientLimit(limit);
    this.clients.set(key, created);
    return created;
  }

  // One semaphore per unit and per method for the life of the application,
  // so every registration of a name shares its limit
  #queue(key, parameters) {
    if (!parameters) return null;
    const known = this.queues.get(key);
    if (known) return known;
    const semaphore = new Semaphore(parameters);
    this.queues.set(key, semaphore);
    return semaphore;
  }

  #unregister(unit, entries) {
    const registered = this.units.get(unit);
    if (!registered) return;
    for (const name of entries.keys()) {
      if (registered.get(name) === entries.get(name)) registered.delete(name);
    }
    if (registered.size === 0) this.units.delete(unit);
  }

  getMethod(name, ver, methodName) {
    const registered = this.units.get(name)?.get(methodName);
    if (registered) return registered;
    const found = this.#getUnit(name, ver);
    if (!found) return null;
    return found.unit[found.version]?.[methodName] || null;
  }

  execute(method, ...args) {
    return method(...args).catch((error) => {
      const msg = `Failed to execute method: ${error?.message}`;
      this.console.error(msg, error.stack);
      return Promise.reject(error);
    });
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

    this.onWatchChange = (filePath) => {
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
    };

    this.onWatchDelete = async (filePath) => {
      const { relPath, target } = this.#resolvePlace(filePath);
      if (!target) return;
      target.delete(filePath);
      if (threadId === 1) this.console.debug(`Deleted: /${relPath}`);
    };

    this.onWatchBefore = async (changes) => {
      const certPath = this.cert.path;
      const changed = changes.filter((change) => {
        const name = change[0];
        return name.startsWith(certPath);
      });
      if (changed.length === 0) return;
      await this.cert.before(changed);
    };

    this.watcher.on('change', this.onWatchChange);
    this.watcher.on('delete', this.onWatchDelete);
    this.watcher.on('before', this.onWatchBefore);
  }

  introspect(units) {
    const intro = {};
    for (let i = 0; i < units.length; i++) {
      const unitName = units[i];
      const parts = unitName.split('.');
      const name = parts[0];
      const ver = parts[1] ?? '*';
      const found = this.#getUnit(name, ver);
      const registered = this.units.get(name);
      if (!found && !registered) continue;
      const files = found
        ? this.api.signatures[`${name}.${found.version}`]
        : {};
      intro[name] = registered ? mergeSignatures(files, registered) : files;
    }
    return intro;
  }
}

module.exports = new Application();

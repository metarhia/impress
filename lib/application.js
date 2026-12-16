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
const { Calls, unavailable } = require('./calls.js');
const { Services } = require('./services.js');
const { Code } = require('./code.js');
const { Static } = require('./static.js');
const { Cert } = require('./cert.js');
const { Schemas } = require('./schemas.js');
const scheduler = require('./scheduler.js');
const { peer } = require('./link.js');
const {
  splitName,
  isListed,
  readProtection,
  createServerPolicy,
} = require('./protection.js');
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

    this.services = new Services(this);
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
    this.semaphore = new Queue(thread?.queue ?? this.config.network.queue);
    this.startWatch();
    this.createSandbox();
    this.sandbox.application.invoke = invoke;
    this.sandbox.application.emit('loading');
    const loadCode = async () => {
      await this.schemas.load();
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
      this.watcher.off('change', this.onWatchChange);
      this.watcher.off('delete', this.onWatchDelete);
      this.watcher.off('before', this.onWatchBefore);
      this.watcher.close();
    }
    await this.calls.close(grace);
    if (this.kind === 'server' && this.server) {
      const remaining = Math.max(0, Math.floor(deadline - performance.now()));
      try {
        const drained = await this.server.drain(remaining);
        if (!drained) this.console.warn('Timed out sending RPC replies');
      } catch (error) {
        this.console.error(error);
      }
    }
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
    await server.prepare();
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
    sandbox.api = Object.create(null);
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
    }
    return this.discovery;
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

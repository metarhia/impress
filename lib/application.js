'use strict';

const { errorToLog } = require('metautil');

const { node, npm, metarhia, wt } = require('./deps.js');
const { threadId, workerData } = wt;
const { Error, DomainError, Semaphore } = metarhia.metautil;
const { EventEmitter } = node.events;
const { Server, Listener } = metarhia.metacom;
const { Balancer } = require('./balancer.js');
const { DirectoryWatcher } = metarhia.metawatch;
const { Api } = require('./api.js');
const { Calls } = require('./calls.js');
const { Code } = require('./code.js');
const { Static } = require('./static.js');
const { Cert } = require('./cert.js');
const { Schemas } = require('./schemas.js');
const scheduler = require('./scheduler.js');
const { peer } = require('./link.js');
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
    // The planned thread, empty on workers of the pool
    this.thread = workerData.thread ?? {};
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
    this.cert = new Cert('cert', this, { ext: ['pem', 'domains'] });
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
    this.listener = null;
    this.providers = [];
    this.servers = [];
    this.onWatchChange = null;
    this.onWatchDelete = null;
    this.onWatchBefore = null;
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

  async load({ invoke }) {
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
    this.startWatch();
    this.createSandbox();
    this.sandbox.application.invoke = invoke;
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
    const network = config.network;
    const queue = thread?.queue || network.queue;
    this.semaphore = new Semaphore(queue);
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
    const grace = this.config?.services?.grace ?? Math.floor(stop / 2);
    if (this.watcher) {
      this.watcher.off('change', this.onWatchChange);
      this.watcher.off('delete', this.onWatchDelete);
      this.watcher.off('before', this.onWatchBefore);
      this.watcher.close();
    }
    await this.calls.close(grace);
    await this.domain.stop();
    await this.db.stop();
    await this.lib.stop();
    await Promise.all(this.providers.map((provider) => provider.stop()));
    if (this.listener) await this.listener.close();
    await Promise.all(this.servers.map((server) => server.close()));
    if (this.logger) await this.logger.close();
  }

  #secureContext(servername) {
    return this.cert.contextFor(servername)?.creds ?? null;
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

  #openApplication(thread) {
    const options = {
      host: thread.host,
      protocol: 'http',
      nagle: thread.nagle,
      timeouts: thread.timeouts,
      cors: thread.cors ?? undefined,
    };
    const server = new Server(this, options);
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
      const server = this.#openApplication(thread);
      handlers['http/1.1'] = server;
      handlers.h2 = server;
      this.server = server;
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
    const worker = { id: `W${threadId}` };
    const server = { host, port, protocol };
    const introspect = async (units) => this.introspect(units);
    const record = {
      worker,
      server,
      resources,
      schemas,
      scheduler,
      introspect,
    };
    const application = new UserApplication(record);
    const sandbox = { ...SANDBOX, console, application, config };
    sandbox.api = {};
    for (const name of CODE_PLACES) sandbox[name] = this[name].tree;
    this.sandbox = metarhia.metavm.createContext(sandbox);
  }

  #getUnit(name, ver) {
    const unit = this.api.collection[name];
    if (!unit) return null;
    const version = ver === '*' ? unit.default : parseInt(ver, 10);
    return { unit, version };
  }

  getMethod(name, ver, methodName) {
    const found = this.#getUnit(name, ver);
    if (!found) return null;
    return found.unit[found.version]?.[methodName] || null;
  }

  #hasServer() {
    return this.kind === 'server' && Boolean(this.thread.application);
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
      if (!found) continue;
      intro[name] = this.api.signatures[`${name}.${found.version}`];
    }
    return intro;
  }
}

module.exports = new Application();

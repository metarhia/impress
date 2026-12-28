'use strict';

process.title = 'impress';

const fsp = require('node:fs').promises;
const { Socket } = require('node:net');
const { Worker, MessageChannel } = require('node:worker_threads');
const path = require('node:path');

const { Config } = require('metaconfiguration');
const metavm = require('metavm');
const { until, errorToLog } = require('metautil');
const { Logger } = require('metalog');
const { MetacomPeer } = require('metacom');

const { Planner } = require('./lib/planner.js');
const { WorkerPool, runOnPool } = require('./lib/pool.js');
const { ProviderCalls } = require('./lib/providers.js');
const configLib = require('./lib/config.js');
const { collectConfigErrors, planThreads } = configLib;
const { loadProviders, copyWarnings } = configLib;

const PATH = process.cwd();
const WORKER_PATH = path.join(__dirname, 'lib/worker.js');
const REPORTER_PATH = `file://${path.join(__dirname, 'lib/reporter.js')}`;
const LOG_PATH = path.join(PATH, 'log');
const CTRL_C = 3;
const RESTART_MS = 1000;
const STOP_MS = 5000;
const OUTPUT_STEP_MS = 10;
const LOG_OPTIONS = { path: LOG_PATH, home: PATH, workerId: 0 };
const CONTEXT = metavm.createContext({ process });
const CFG_OPTIONS = { mode: process.env.MODE, context: CONTEXT };

const impress = {
  logger: null,
  config: null,
  planner: null,
  close: () => {},
  finalization: false,
  initialization: true,
  stopping: false,
  // The reason why the start has failed
  failure: '',
  console,
  applications: new Map(),
  loaded: false,
  lastWorkerId: 0,
  outputs: new Set(),
  // Modules that threads could not load, each is logged once
  missing: new Set(),
  deadline: 0,
  startTimer: null,
};

// Node installs synchronous writers on Windows stdio pipes. A full pipe
// would block even the shutdown timer. Restore normal socket writes only
// when both the per-stream override and the native switch are present.
const enableAsyncOutput = (stream) => {
  if (process.platform !== 'win32' || stream.isTTY) return;
  if (!(stream instanceof Socket) || !Object.hasOwn(stream, '_write')) return;
  if (stream._handle?.setBlocking?.(false) !== 0) return;
  stream._write = Socket.prototype._write;
  stream._writev = Socket.prototype._writev;
};

// Output of threads passes the main thread and waits in its stdout for a
// slow reader. A pipe of a thread ends with the thread or a stream error.
for (const target of [process.stdout, process.stderr]) {
  enableAsyncOutput(target);
  target.on('unpipe', (output) => impress.outputs.delete(output));
}

const isWritten = () => {
  if (impress.outputs.size > 0) return false;
  const streams = [process.stdout, process.stderr];
  return streams.every((stream) => stream.writableLength === 0);
};

// The last lines tell why a server stopped. The wait ends at the deadline
// of the shutdown, so a reader that never reads can not hold the process.
const flushOutput = async () => {
  const limit = impress.config?.lifecycle.stop ?? STOP_MS;
  const deadline = impress.deadline || performance.now() + limit;
  const left = Math.max(0, Math.floor(deadline - performance.now()));
  await until(isWritten, left, { interval: OUTPUT_STEP_MS }).catch(() => {});
};

const exit = async (message, code) => {
  if (impress.finalization) return;
  impress.finalization = true;
  impress.console.info(message);
  if (impress.logger?.active) await impress.logger.close();
  await flushOutput();
  process.exit(code);
};

const hasThreads = () => {
  const applications = [...impress.applications.values()];
  return applications.some((app) => app.threads.size > 0);
};

const removeThread = (app, id) => {
  app.threads.delete(id);
  if (app.threads.size > 0) return;
  impress.applications.delete(app.path);
  app.providers.clear();
  if (!hasThreads()) impress.close();
};

const stop = async (signal = 'SIGINT', code = 0) => {
  if (impress.stopping) return;
  impress.stopping = true;
  const limit = impress.config?.lifecycle.stop ?? STOP_MS;
  impress.deadline = performance.now() + limit;
  clearTimeout(impress.startTimer);
  const saved = impress.planner?.close();
  const portsClosed = new Promise((resolve) => {
    impress.console.info('Graceful shutdown in worker 0');
    const timeout = setTimeout(() => {
      impress.console.error('Exit with graceful shutdown timeout');
      resolve();
    }, limit);
    impress.close = async () => {
      await saved;
      clearTimeout(timeout);
      resolve();
    };
  });
  if (!hasThreads()) impress.close();
  for (const app of impress.applications.values()) {
    for (const id of app.restarts.keys()) {
      clearTimeout(app.restarts.get(id));
      removeThread(app, id);
    }
    app.restarts.clear();
    for (const link of app.links.values()) {
      const stopping = link.call('thread', 'stop');
      stopping.catch(() => undefined);
    }
  }
  await portsClosed;
  if (impress.failure) return void exit(impress.failure, 1);
  exit(`Application server stopped by ${signal}`, code);
};

// Threads that run when a start fails end like after a signal, so their
// stop hooks can close what they hold
const failStart = (message) => {
  if (impress.stopping) return;
  impress.failure ||= message;
  if (hasThreads()) return void stop();
  impress.stopping = true;
  exit(impress.failure, 1);
};

const logError = (type) => (caught) => {
  const error = caught ?? new Error('Unknown');
  const isWarning = type === 'warning';
  // Node.js makes warnings, any other value can come from a client
  if (isWarning && error.name === 'ExperimentalWarning') return;
  impress.console.error(`${type}: ${errorToLog(error)}`);
  if (isWarning) return;
  if (impress.initialization) failStart('Can not start Application server');
};

// The limit of the first application holds for all of them
const failLateStart = (limit) => {
  const applications = [...impress.applications.values()];
  const late = applications.filter((app) => !app.started);
  const names = late.map((app) => app.path).join(', ');
  const reason = `${limit} ms are over, not started: ${names}`;
  impress.console.error(`Initialization timeout: ${reason}`);
  failStart('Can not start Application server');
};

// Tasks start when every application has started
const openPlanner = () => {
  if (!impress.loaded || impress.stopping) return;
  for (const app of impress.applications.values()) {
    if (!app.started) return;
  }
  clearTimeout(impress.startTimer);
  impress.initialization = false;
  impress.planner.open();
};

const threadUnits = (app, worker, kind) => ({
  thread: {
    started: async () => {
      if (kind === 'worker') app.pool.add(worker);
      // Threads that end after a failed start never serve
      if (impress.stopping) return;
      // A thread started again after a failure joins threads that run
      if (app.started) {
        return void app.links.get(worker)?.send('thread', 'ready', {});
      }
      app.ready++;
      if (app.threads.size !== app.ready) return;
      app.started = true;
      impress.console.info(`App started: ${app.path}`);
      for (const link of app.links.values()) link.send('thread', 'ready', {});
      openPlanner();
    },
    missing: (modules) => {
      const added = modules.filter((text) => !impress.missing.has(text));
      if (added.length === 0) return;
      for (const text of added) impress.missing.add(text);
      impress.console.error(`Can not load modules:\n${added.join('\n')}`);
    },
    // The reply does not wait for the shutdown
    terminate: async ({ code }) => void stop('TERMINATE', code),
  },
  planner: {
    add: (task) => impress.planner.add({ ...task, app: app.path }),
    remove: ({ id }) => impress.planner.remove(id),
    stop: ({ name }) => impress.planner.stop(name),
  },
  pool: {
    invoke: (request) => runOnPool(app, request),
  },
  provider: {
    join: (joined) => app.providers.join(worker, joined),
    call: (request) => app.providers.call(request),
  },
});

const startWorker = async (app, kind, thread, id = ++impress.lastWorkerId) => {
  const { port1, port2 } = new MessageChannel();
  const { path: dir } = app;
  // The planned ID survives restarts. Only threads that load a place log it.
  if (kind === 'worker' || thread.application) app.codeLogger ||= id;
  if (thread?.application || thread?.tls) app.certLogger ||= id;
  const workerData = {
    id,
    kind,
    root: PATH,
    path: dir,
    thread,
    port: port2,
    logCode: app.codeLogger === id,
    logCert: app.certLogger === id,
  };
  const execArgv = [...process.execArgv, `--test-reporter=${REPORTER_PATH}`];
  const transferList = [port2];
  const trackUnmanagedFds = true;
  const options = { trackUnmanagedFds, workerData, execArgv, transferList };
  const startedAt = performance.now();
  const worker = new Worker(WORKER_PATH, options);
  // It is gone after the exit
  const { threadId } = worker;
  impress.outputs.add(worker.stdout);
  impress.outputs.add(worker.stderr);
  const link = new MetacomPeer({ port: port1 });
  const units = threadUnits(app, worker, kind);
  const names = Object.keys(units);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    link.register(name, units[name]);
  }
  // A link closes before its worker exits
  link.once('close', () => {
    app.links.delete(worker);
    app.pool.remove(worker);
    app.providers.remove(worker);
  });
  await link.open();
  app.links.set(worker, link);
  app.threads.add(id);

  worker.on('error', (error) => {
    impress.console.error(errorToLog(error));
  });

  // A thread that ends by itself is started again, whatever its code, after
  // a pause if it ended at once: a lasting cause makes no tight loop
  worker.on('exit', (code) => {
    link.close();
    if (impress.stopping) return void removeThread(app, id);
    if (impress.initialization && !app.started) {
      removeThread(app, id);
      return void failStart('Can not start Application server');
    }
    const end = `Worker ${threadId} ended with code ${code}`;
    impress.console.warn(`${end} and is started again`);
    const lifetime = performance.now() - startedAt;
    const delay = lifetime < RESTART_MS ? RESTART_MS : 0;
    const timer = setTimeout(() => {
      app.restarts.delete(id);
      startWorker(app, kind, thread, id);
    }, delay);
    app.restarts.set(id, timer);
  });
};

const validateConfig = (config, discovered) => {
  const messages = collectConfigErrors(config, discovered);
  for (let i = 0; i < messages.length; i++) {
    impress.console.error(messages[i]);
  }
  if (messages.length > 0) {
    failStart('Application server configuration is invalid');
  }
};

const loadApplication = async (dir, master, discovered) => {
  impress.console.info(`Start: ${dir}`);
  const configPath = path.join(dir, 'config');
  const config = await new Config(configPath, CFG_OPTIONS).catch((error) => {
    const { stack } = error;
    const reason = `Can not read configuration: ${configPath}\n${stack}`;
    // The shutdown can take long, so the log tells the reason before it
    impress.console.info(reason);
    failStart('Application server configuration is invalid');
    return null;
  });
  if (config) validateConfig(config, discovered);
  // No threads are added to those that end
  if (impress.stopping) return;
  if (master) {
    const limit = config.lifecycle.start;
    impress.startTimer = setTimeout(failLateStart, limit, limit);
    const logger = await new Logger({ ...LOG_OPTIONS, ...config.log });
    logger.on('error', logError('Logger'));
    if (logger.active) impress.console = logger.console;
    impress.logger = logger;
    const warnings = copyWarnings(PATH);
    for (const text of warnings) impress.console.warn(text);
    const tasksPath = path.join(dir, 'tasks');
    const tasksConfig = config.scheduler;
    impress.planner = await new Planner(tasksPath, tasksConfig, impress);
    impress.config = config;
  }
  if (impress.stopping) return;
  const workers = config.workers;
  const threads = new Set();
  const pool = new WorkerPool({ size: workers.pool, timeout: workers.wait });
  const links = new Map();
  const known = discovered.providers;
  const names = known.map((provider) => provider.name);
  const providers = new ProviderCalls(names, links);
  const app = {
    path: dir,
    config,
    threads,
    restarts: new Map(),
    codeLogger: 0,
    certLogger: 0,
    pool,
    links,
    providers,
    ready: 0,
    started: false,
  };
  const planned = planThreads(config.server, config.network, known);
  for (let i = 0; i < planned.length; i++) {
    const thread = planned[i];
    const front = thread.balance || thread.redirect;
    const kind = front ? 'balancer' : 'server';
    await startWorker(app, kind, thread);
  }
  for (let i = 0; i < workers.pool; i++) await startWorker(app, 'worker', null);
  // Without threads there is nothing to wait for
  if (threads.size === 0) {
    app.started = true;
    impress.console.info(`No threads configured: ${dir}`);
  }
  impress.applications.set(dir, app);
};

const parseApplicationsFile = async () => {
  try {
    const data = await fsp.readFile('.applications', 'utf8');
    return data.split(/[\r\n\s]+/).filter((s) => s.length !== 0);
  } catch {
    return [path.join(PATH, 'application')];
  }
};

const loadApplications = async () => {
  const applications = await parseApplicationsFile();
  const discovered = loadProviders(PATH);
  for (let i = 0; i < applications.length; i++) {
    const dir = applications[i];
    const location = path.isAbsolute(dir) ? dir : path.join(PATH, dir);
    await loadApplication(location, i === 0, discovered);
    if (impress.stopping) return;
  }
};

process.removeAllListeners('warning');
process.stdout.on('error', (error) => {
  if (impress.logger) impress.logger.toStdout = {};
  if (error.code !== 'EPIPE') logError('Standard output')(error);
});
process.on('warning', logError('warning'));
process.on('uncaughtException', logError('Uncaught exception'));
process.on('unhandledRejection', logError('Unhandled rejection'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));

// Windows child.kill(SIGINT|SIGTERM) calls TerminateProcess and never
// runs the handlers above. A parent can spawn with an IPC channel and
// send 'shutdown' to take the same path.
if (process.connected) {
  process.on('message', (message) => {
    if (message === 'shutdown') stop('SIGTERM');
  });
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.on('data', (data) => {
    const key = data[0];
    if (key === CTRL_C) stop();
  });
}
const start = async () => {
  await loadApplications();
  impress.loaded = true;
  openPlanner();
};

start().catch(logError('Initialization'));

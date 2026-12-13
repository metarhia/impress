'use strict';

const { errorToLog } = require('metautil');

const { node, metarhia, notLoaded, wt } = require('./deps.js');
const { threadId } = wt;
const { isHashObject } = metarhia.metautil;

const application = require('./application.js');
const { peer } = require('./link.js');
const { callLimit, findJob } = require('./pool.js');

const logError = (type) => async (caught) => {
  const error = caught ?? new Error('Unknown');
  const isWarning = type === 'warning';
  // Node.js makes warnings, any other value can come from a client
  if (isWarning && error.name === 'ExperimentalWarning') return;
  console.error(`${type}: ${errorToLog(error)}`);
  if (isWarning) return;
  if (application.initialization && !application.finalization) {
    console.info(`Initialization failed in worker ${threadId}`);
    await application.shutdown();
    process.exit(1);
  }
};

const onWarning = logError('warning');
const onUncaught = logError('uncaughtException');
const onRejection = logError('unhandledRejection');

process.removeAllListeners('warning');
process.on('warning', onWarning);
process.on('uncaughtException', onUncaught);
process.on('unhandledRejection', onRejection);

const invoke = ({ method, args, exclusive = false }) => {
  const { wait, timeout } = application.config.workers;
  const limit = callLimit(timeout, wait);
  return peer.call('pool', 'invoke', { method, args, exclusive }, limit);
};

const execute = async (handler, args, context) => handler(args, context);

// Jobs share the shutdown rules of calls: refused once it begins, given
// the grace to finish, then aborted through the signal of their context
const run = async ({ method, args = {} }) => {
  const { sandbox, config, calls } = application;
  const handler = findJob(sandbox, method);
  if (!handler) throw new Error('Handler not found');
  if (!isHashObject(args)) {
    throw new TypeError('Arguments of a job must be an object');
  }
  const context = { signal: null };
  const work = () => execute(handler, args, context);
  try {
    return await calls.run(context, config.workers.timeout, work);
  } catch (error) {
    application.console.error(errorToLog(error));
    throw error;
  }
};

// Answers when the jobs that run now have ended. A pool worker has no server,
// so all its calls are jobs
const idle = () => application.calls.settled();

const stop = async () => {
  if (application.finalization) return;
  console.info(`Graceful shutdown in worker ${threadId}`);
  await application.shutdown();
  process.exit(0);
};

peer.register('thread', { stop });
peer.subscribe('thread', 'ready', () => {
  application.emit('ready');
  application.sandbox?.application.emit('ready');
});

const init = async () => {
  await peer.open();
  const cfgPath = node.path.join(application.path, 'config');
  const context = metarhia.metavm.createContext({ process });
  const cfgOptions = { mode: process.env.MODE, context };
  const { Config } = metarhia.metaconfiguration;
  const config = await new Config(cfgPath, cfgOptions);
  const logPath = node.path.join(application.root, 'log');
  const home = application.root;
  const logOptions = { path: logPath, workerId: threadId, ...config.log, home };
  const logger = await new metarhia.metalog.Logger(logOptions);
  const onLoggerError = logError('logger error');
  logger.on('error', onLoggerError);
  if (logger.active) global.console = logger.console;
  application.config = config;
  application.logger = logger;
  application.console = console;

  if (notLoaded.size > 0) {
    if (threadId === 1) {
      const libs = Array.from(notLoaded).join('\n');
      console.error(`Can not load modules:\n${libs}`);
    }
    process.exit(0);
  }

  await application.load({ invoke });
  if (application.sandbox) peer.register('pool', { run, idle });
  console.info(`Application started in worker ${threadId}`);
  await peer.call('thread', 'started');
};

init().catch(logError(`Can not start worker ${threadId}`));

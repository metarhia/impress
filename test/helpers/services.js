'use strict';

const wt = require('node:worker_threads');
const cwd = process.cwd();

const thread = { application: true, providers: [] };
wt.workerData = { id: 1, kind: 'server', root: cwd, path: cwd, thread };

const { until, KeyedSemaphore } = require('metautil');
const { createQueue } = require('../../lib/queue.js');
const application = require('../../lib/application.js');
const { Calls } = require('../../lib/calls.js');

const queue = { concurrency: 20, size: 20, timeout: 100 };

const prepare = (services = undefined, request = 1000) => {
  const timeouts = { request };
  application.config = { network: { timeouts, queue }, services };
  application.semaphore = createQueue(queue);
  application.timeouts = timeouts;
  application.finalization = false;
  application.server = null;
  application.protection = null;
  application.discovery = null;
  application.keyOf = null;
  application.guard = null;
  application.calls = new Calls();
  application.services.units.clear();
  application.services.queues = new KeyedSemaphore();
  application.services.counts.clear();
};

// The sequence Metacom runs for one call
const callProc = async (proc, context = {}, args = {}) => {
  await proc.enter(context);
  try {
    return await proc.invoke(context, args);
  } finally {
    proc.leave(context);
  }
};

const callMethod = async (unit, name, context, args) =>
  callProc(application.getMethod(unit, '*', name), context, args);

const waitFor = (check) => until(check, 2000, { interval: 2 });

const aborted = (signal) =>
  new Promise((resolve) => {
    const onAbort = () => resolve(signal.reason);
    if (signal.aborted) return void onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  });

module.exports = {
  application,
  prepare,
  queue,
  callProc,
  callMethod,
  waitFor,
  aborted,
};

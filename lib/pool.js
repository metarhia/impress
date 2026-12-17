'use strict';

const { Pool } = require('metautil');

const LINK_MARGIN_MS = 1000;

// A handler may itself throw an error with the same code
class NoThreadError extends Error {
  code = 'ENOTHREAD';
}

// Zero turns the limit off. A link call without a limit needs a signal.
const callLimit = (timeout, wait = 0) => {
  if (timeout) return { timeout: wait + timeout + LINK_MARGIN_MS };
  const { signal } = new AbortController();
  return { timeout: 0, signal };
};

// The pool of Metautil 5 can not remove an item or add a busy one
class WorkerPool extends Pool {
  // The worker is busy until the first release. It takes the place of
  // a removed one, so calls that wait for it are served.
  add(worker) {
    const index = this.items.indexOf(null);
    if (index !== -1) {
      this.items[index] = worker;
      return;
    }
    this.items.push(worker);
    this.free.push(false);
    this.size++;
  }

  remove(worker) {
    const index = this.items.indexOf(worker);
    if (index === -1) return;
    if (this.free[index]) this.available--;
    this.free[index] = false;
    this.items[index] = null;
  }
}

const runOnPool = async (app, request, start) => {
  const { pool, links } = app;
  const exclusive = request.exclusive === true;
  // A call that had to wait gets a captured worker even if it is shared
  const captured = exclusive || pool.available === 0;
  const waiting = exclusive ? pool.capture() : pool.next();
  const worker = await waiting.catch(() => null);
  const link = links.get(worker);
  if (!link || (start && !start())) {
    if (link && captured) pool.release(worker);
    throw new NoThreadError('No thread available');
  }
  const call = { method: request.method, args: request.args };
  const limit = callLimit(app.config.workers.timeout);
  const release = () => {
    if (links.has(worker)) pool.release(worker);
  };
  try {
    const result = await link.call('pool', 'run', call, limit);
    if (captured) release();
    return result;
  } catch (error) {
    // A job that outlives its reply keeps the worker until it has ended
    if (captured && links.has(worker)) {
      const ended = link.call('pool', 'idle', {}, callLimit(0));
      ended.then(release, release);
    }
    throw error;
  }
};

module.exports = { callLimit, WorkerPool, NoThreadError, runOnPool };

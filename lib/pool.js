'use strict';

const { LINK_MARGIN_MS } = require('../schemas/fields.js');

// A handler may itself throw an error with the same code
class NoThreadError extends Error {
  code = 'ENOTHREAD';

  constructor() {
    super('No thread available');
  }
}

// Zero turns the limit off. A link call without a limit needs a signal.
const callLimit = (timeout, wait = 0) => {
  if (timeout) return { timeout: wait + timeout + LINK_MARGIN_MS };
  const { signal } = new AbortController();
  return { timeout: 0, signal };
};

// The code of the application, as a job names it
const JOB_PLACES = ['lib', 'domain', 'db', 'bus', 'api'];

// Own properties only, so a name never leads to what they inherit
const findJob = (sandbox, method) => {
  const names = typeof method === 'string' ? method.split('.') : [];
  if (!JOB_PLACES.includes(names[0])) return null;
  let step = sandbox;
  for (const name of names) {
    if (!step || !Object.hasOwn(step, name)) return null;
    step = step[name];
  }
  return typeof step === 'function' ? step : null;
};

// Workers that have started. Each runs any number of shared jobs or one
// exclusive job. An exclusive job claims a worker at once: no other job
// starts there any more, and it starts itself when the jobs there end, so
// neither kind of job can hold the other one back for ever.
class WorkerPool {
  // The planned number of workers and the time a job waits for one
  constructor({ size = 0, timeout = 0 } = {}) {
    this.size = size;
    this.timeout = timeout;
    // worker: { worker, jobs, claim }, the least recently used first
    this.slots = new Map();
    // Jobs that have not started, the oldest first
    this.waiting = new Set();
  }

  add(worker) {
    this.slots.set(worker, { worker, jobs: 0, claim: null });
    this.#serve();
  }

  // A job that waited for the end of others here takes another worker
  remove(worker) {
    const slot = this.slots.get(worker);
    if (!slot) return;
    this.slots.delete(worker);
    const { claim } = slot;
    if (this.waiting.has(claim)) claim.slot = null;
    this.#serve();
  }

  // Resolves with a job that holds its worker until release
  take(exclusive = false) {
    return new Promise((resolve, reject) => {
      if (this.size === 0) throw new NoThreadError();
      const job = { exclusive, slot: null, start: null, timer: null };
      job.start = () => {
        clearTimeout(job.timer);
        this.waiting.delete(job);
        job.slot.jobs++;
        resolve(job);
      };
      const refuse = () => {
        this.waiting.delete(job);
        reject(new NoThreadError());
        if (!job.slot) return;
        job.slot.claim = null;
        this.#serve();
      };
      this.waiting.add(job);
      job.timer = setTimeout(refuse, this.timeout);
      // Older jobs without a worker wait since none is open for this one too
      this.#tryStart(job);
    });
  }

  release({ slot, exclusive }) {
    slot.jobs--;
    if (exclusive) slot.claim = null;
    this.#serve();
  }

  // After every change of the workers and their claims
  #serve() {
    for (const job of this.waiting) this.#tryStart(job);
  }

  #tryStart(job) {
    job.slot ??= this.#choose();
    const { slot, exclusive } = job;
    if (!slot) return;
    if (exclusive) slot.claim = job;
    if (!exclusive || slot.jobs === 0) job.start();
  }

  // The worker with the fewest jobs among those without a claim
  #choose() {
    let best = null;
    for (const slot of this.slots.values()) {
      if (slot.claim) continue;
      if (!best || slot.jobs < best.jobs) best = slot;
    }
    if (!best) return null;
    this.slots.delete(best.worker);
    this.slots.set(best.worker, best);
    return best;
  }
}

// Runs a job on a worker of the pool. The job holds the worker until its
// handler has ended, which can be later than its reply.
const runOnPool = async (app, request, canStart = () => true) => {
  const { pool, links, config } = app;
  const job = await pool.take(request.exclusive === true);
  const link = links.get(job.slot.worker);
  if (!link || !canStart()) {
    pool.release(job);
    throw new NoThreadError();
  }
  const release = () => pool.release(job);
  const call = { method: request.method, args: request.args };
  try {
    const limit = callLimit(config.workers.timeout);
    const result = await link.call('pool', 'run', call, limit);
    release();
    return result;
  } catch (error) {
    // After a failed reply the worker tells when its jobs have ended. The
    // call fails with the link when the worker itself has ended.
    const ended = link.call('pool', 'idle', {}, callLimit(0));
    ended.then(release, release);
    throw error;
  }
};

module.exports = {
  callLimit,
  findJob,
  WorkerPool,
  NoThreadError,
  runOnPool,
};

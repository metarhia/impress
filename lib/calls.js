'use strict';

const { Error } = require('metautil');

// A thread link rebuilds the error of a job, only the text tells it then
const TIMEOUT_TEXT = /^Timeout of \d+ms reached$/;

const timeoutText = (timeout) => `Timeout of ${timeout}ms reached`;

const isTimeoutText = (text) => TIMEOUT_TEXT.test(text);

const unavailable = () =>
  new Error('Application is shutting down', { code: 503 });

// Calls in flight of one visitor, an account or an address, in one scope.
// All scopes count in one map, a count exists only while it is not zero.
class ClientLimit {
  constructor(counts, scope, limit) {
    this.counts = counts;
    this.scope = scope;
    this.limit = limit;
  }

  // Returns the entry to free. A scope has no dots, so the first one ends it.
  take(key) {
    const entry = `${this.scope}.${key}`;
    const count = this.counts.get(entry) ?? 0;
    if (count >= this.limit) {
      throw new Error('Too many requests', { code: 429 });
    }
    this.counts.set(entry, count + 1);
    return entry;
  }

  free(entry) {
    const count = this.counts.get(entry);
    if (count > 1) this.counts.set(entry, count - 1);
    else this.counts.delete(entry);
  }
}

// One call from admission to the end of its handler. It owns everything
// it took: client counts, queue slots and the listener on its parent.
class Call {
  #parent = null;
  #controller = new AbortController();
  #abort = null;
  #clients = [];
  #queues = [];
  // The handler has started, only its end can release the call
  running = false;
  // A promise of its end
  handling = null;

  constructor(context) {
    const parent = context.signal;
    if (parent) {
      this.#parent = parent;
      this.#abort = () => this.abort(parent.reason);
      parent.addEventListener('abort', this.#abort, { once: true });
    }
    context.signal = this.signal;
  }

  get signal() {
    return this.#controller.signal;
  }

  abort(reason) {
    this.#controller.abort(reason);
  }

  count(clients, key) {
    for (const limit of clients) {
      const entry = limit.take(key);
      this.#clients.push({ limit, entry });
    }
  }

  // Null when a slot is free, else a promise of the slot
  occupy(queue) {
    const wait = queue.take(this.signal);
    if (wait) return this.#waitFor(queue, wait);
    this.#queues.push(queue);
    return null;
  }

  // A slot can be given to a call that is aborted at the same time
  async #waitFor(queue, wait) {
    await wait;
    this.#queues.push(queue);
    this.signal.throwIfAborted();
  }

  release() {
    this.#parent?.removeEventListener('abort', this.#abort);
    for (const queue of this.#queues) queue.leave();
    for (const { limit, entry } of this.#clients) limit.free(entry);
  }
}

// A call stays here until it is released, which happens exactly once: when
// its handler settles, or when the call ends before the handler has started.
class Calls {
  #calls = new Map();
  #reason = null;
  #idle = null;

  get size() {
    return this.#calls.size;
  }

  open(context) {
    if (this.#reason) throw this.#reason;
    context.signal?.throwIfAborted();
    const call = new Call(context);
    this.#calls.set(context, call);
    return call;
  }

  // The reply is ready. A handler that outlives it keeps its call.
  leave(context) {
    const call = this.#calls.get(context);
    if (call && !call.running) this.#finish(context, call);
  }

  #finish(context, call) {
    this.#calls.delete(context);
    call.release();
    if (!this.#calls.size) this.#idle?.resolve();
  }

  // The reply has a deadline, the handler has none. Jobs of the pool have
  // no admission, their call begins here. All handlers are asynchronous
  // functions, so work never throws at once.
  run(context, timeout, work) {
    return new Promise((resolve, reject) => {
      const call = this.#calls.get(context) ?? this.open(context);
      call.signal.throwIfAborted();
      call.running = true;
      let timer = null;
      if (timeout) {
        timer = setTimeout(() => {
          const message = timeoutText(timeout);
          const error = new Error(message, { code: 'ETIMEOUT' });
          reject(error);
          call.abort(error);
        }, timeout);
      }
      const finish = () => {
        clearTimeout(timer);
        this.#finish(context, call);
      };
      call.handling = work();
      call.handling.then(
        (result) => {
          finish();
          resolve(result);
        },
        (error) => {
          finish();
          reject(error);
        },
      );
    });
  }

  // Resolves when the handlers that run now have settled, also those whose
  // reply was a timeout. Later ones are not waited for
  async settled() {
    const calls = Array.from(this.#calls.values());
    await Promise.allSettled(calls.map((call) => call.handling));
  }

  // Refuses new and queued calls, aborts running ones after the grace and
  // resolves when the last handler has settled
  async close(grace = 0) {
    if (this.#reason) {
      await this.#idle.promise;
      return;
    }
    const reason = unavailable();
    this.#reason = reason;
    this.#idle = Promise.withResolvers();
    if (!this.#calls.size) return void this.#idle.resolve();
    for (const call of this.#calls.values()) {
      if (!call.running || !grace) call.abort(reason);
    }
    const abortAll = () => {
      for (const call of this.#calls.values()) call.abort(reason);
    };
    const timer = grace ? setTimeout(abortAll, grace) : null;
    await this.#idle.promise;
    clearTimeout(timer);
  }
}

module.exports = { ClientLimit, Calls, isTimeoutText, unavailable };

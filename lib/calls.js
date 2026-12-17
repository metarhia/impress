'use strict';

const { Error } = require('metautil');

const unavailable = () =>
  new Error('Application is shutting down', { code: 503 });

// Calls in flight by the key of a visitor: an account or an address
class ClientLimit {
  constructor(limit) {
    this.limit = limit;
    this.counts = new Map();
  }

  take(key) {
    const count = this.counts.get(key) ?? 0;
    if (count >= this.limit) {
      throw new Error('Too many requests', { code: 429 });
    }
    this.counts.set(key, count + 1);
  }

  free(key) {
    const count = this.counts.get(key);
    if (count > 1) this.counts.set(key, count - 1);
    else this.counts.delete(key);
  }
}

class Calls {
  constructor() {
    this.pending = new Set();
    this.active = new Map();
    this.reason = null;
    this.idle = null;
  }

  // The reply has a deadline. The handler owns its slots until it settles.
  run(context, timeout, work) {
    return new Promise((resolve, reject) => {
      if (this.reason) throw this.reason;
      const parent = context.signal;
      parent?.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort(parent.reason);
      parent?.addEventListener('abort', abort, { once: true });
      context.signal = controller.signal;
      const call = { controller, release: null };
      this.active.set(context, call);
      let timer = null;
      if (timeout) {
        timer = setTimeout(() => {
          const message = `Timeout of ${timeout}ms reached`;
          const error = new Error(message, { code: 'ETIMEOUT' });
          reject(error);
          controller.abort(error);
        }, timeout);
      }
      const finish = () => {
        if (timer) clearTimeout(timer);
        parent?.removeEventListener('abort', abort);
        this.active.delete(context);
        if (call.release) call.release.free(context);
        if (!this.active.size) this.idle?.resolve();
      };
      // Both procedure implementations execute asynchronously.
      work().then(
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

  async close(grace = 0) {
    if (this.reason) {
      await this.idle?.promise;
      return;
    }
    this.reason = unavailable();
    for (const cancel of this.pending) cancel(this.reason);
    if (!this.active.size) return;
    this.idle = Promise.withResolvers();
    const abort = () => {
      for (const { controller } of this.active.values()) {
        controller.abort(this.reason);
      }
    };
    const timer = grace ? setTimeout(abort, grace) : null;
    if (!grace) abort();
    await this.idle.promise;
    if (timer) clearTimeout(timer);
  }
}

module.exports = { ClientLimit, Calls, unavailable };

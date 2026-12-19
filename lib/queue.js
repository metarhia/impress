'use strict';

// Waiters can leave independently on disconnect, cancellation or shutdown.
class Queue {
  constructor({ concurrency, size = 0, timeout = 0 }) {
    this.concurrency = concurrency;
    this.counter = concurrency;
    this.size = size;
    this.timeout = timeout;
    this.waiting = new Set();
  }

  get empty() {
    return this.counter === this.concurrency;
  }

  get busy() {
    return this.counter === 0;
  }

  take(signal, pending) {
    if (this.counter > 0) {
      this.counter--;
      return null;
    }
    if (this.waiting.size >= this.size) {
      throw new Error('Semaphore queue is full');
    }
    const expired = () => new Error('Semaphore timeout');
    if (!this.timeout) throw expired();
    return new Promise((resolve, reject) => {
      let timer = null;
      let abort = null;
      const finish = (error) => {
        this.waiting.delete(finish);
        pending?.delete(finish);
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        if (error !== undefined) reject(error);
        else resolve();
      };
      abort = () => finish(signal.reason);
      timer = setTimeout(() => finish(expired()), this.timeout);
      signal?.addEventListener('abort', abort, { once: true });
      pending?.add(finish);
      this.waiting.add(finish);
    });
  }

  leave() {
    if (this.waiting.size === 0) this.counter++;
    else this.waiting.values().next().value();
  }
}

module.exports = { Queue };

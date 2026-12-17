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

  // Null when a slot is free, else a promise of the slot
  take(signal) {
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
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        if (error !== undefined) reject(error);
        else resolve();
      };
      abort = () => finish(signal.reason);
      timer = setTimeout(() => finish(expired()), this.timeout);
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.add(finish);
    });
  }

  leave() {
    if (this.waiting.size === 0) this.counter++;
    else this.waiting.values().next().value();
  }
}

// The queue that everything registered under one name shares. It exists in
// the map only while a call holds a slot, so a name that is replaced keeps
// its limit and a name that is gone leaves nothing to clean up.
class SharedQueue {
  constructor(queues, name, options) {
    this.queues = queues;
    this.name = name;
    this.options = options;
  }

  take(signal) {
    let queue = this.queues.get(this.name);
    if (!queue) {
      queue = new Queue(this.options);
      this.queues.set(this.name, queue);
    }
    return queue.take(signal);
  }

  leave() {
    const queue = this.queues.get(this.name);
    queue.leave();
    if (queue.empty) this.queues.delete(this.name);
  }
}

module.exports = { Queue, SharedQueue };

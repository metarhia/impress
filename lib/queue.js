'use strict';

const { Semaphore } = require('metautil');

// In Metautil a zero timeout means a wait without a limit. Here it means no
// wait at all, so such a queue has no places
const queueOptions = ({ concurrency, size = 0, timeout = 0 }) => ({
  concurrency,
  size: timeout === 0 ? 0 : size,
  timeout,
});

const createQueue = (options) => new Semaphore(queueOptions(options));

// The queue that everything registered under one name shares. The
// KeyedSemaphore holds it only while a call has a slot, so a name that is
// replaced keeps its limit and a name that is gone leaves nothing.
class SharedQueue {
  constructor(queues, name, options) {
    this.queues = queues;
    this.name = name;
    this.options = queueOptions(options);
  }

  // Null when a slot is free, else a promise of the slot
  take(signal) {
    return this.queues.take(this.name, signal, this.options);
  }

  leave() {
    this.queues.leave(this.name);
  }
}

module.exports = { queueOptions, createQueue, SharedQueue };

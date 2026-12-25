'use strict';

const { serialize, deserialize } = require('node:v8');

const { Error, KeyedSemaphore } = require('metautil');

// Bytes of the args of one call, as they travel between threads. Each method
// of a provider keeps so many at most for each application
const MAX_ARGS = 32 * 1024 * 1024;
// A thread that does not answer for so long fails the call
const ANSWER_MS = 10000;
// Calls of one provider wait here in their order, in each of its threads
const ONE_BY_ONE = { concurrency: 1, size: Number.MAX_SAFE_INTEGER };
// Impress and the Listener of Metacom call these themselves
const RESERVED = ['connection', 'datagram', 'stop'];
const REFUSED = 'EPROVIDER';

const refusal = (message) => new Error(message, { code: REFUSED });

const noMethod = (name, method) =>
  refusal(`Provider "${name}" has no method "${method}" to call`);

// The main thread passes and keeps the bytes and never builds the value
const packArgs = (args) => {
  const bytes = serialize(args);
  if (bytes.length <= MAX_ARGS) return bytes;
  throw refusal(`Args have ${bytes.length} bytes, the limit is ${MAX_ARGS}`);
};

// Own functions only, so a name never leads to what a handler inherits
const listMethods = (handler) =>
  Object.getOwnPropertyNames(handler)
    .filter((name) => typeof handler[name] === 'function')
    .filter((name) => !RESERVED.includes(name));

const callHandler = async (handler, { name, method, args }) => {
  // Threads started at different times can have different versions
  if (!listMethods(handler).includes(method)) throw noMethod(name, method);
  try {
    await handler[method](deserialize(args));
  } catch (error) {
    const reason = error?.message ?? error;
    throw refusal(`Provider "${name}" refused "${method}": ${reason}`);
  }
};

// Runs the calls of the main thread in a thread with these handlers, given by
// the name of the package. Calls of one provider run one by one, also after a
// timeout, so an older value never ends up over a newer one
const serveCalls = (handlers) => {
  const queue = new KeyedSemaphore(ONE_BY_ONE);
  return (request) => {
    const { name } = request;
    return queue.run(name, () => callHandler(handlers.get(name), request));
  };
};

const waitAnswers = async (sent) => {
  const results = await Promise.allSettled(sent);
  // A thread that has ended gets the value when it starts again
  const errors = results
    .filter((item) => item.status === 'rejected')
    .map((item) => item.reason)
    .filter((error) => error.code !== 'ECONNRESET');
  const refused = errors.find((error) => error.code === REFUSED);
  return { isRefused: refused !== undefined, error: refused ?? errors[0] };
};

// Calls of one application to the threads that run its protocol providers.
// The last args of each method are kept, and a thread that starts gets them
// before it opens its ports. A call goes to all threads at once and none waits
// for another. Each thread gets the calls in the order in which they came here.
class ProviderCalls {
  // links: by worker, without those that have ended
  constructor(names, links) {
    this.links = links;
    // Number of the last call
    this.last = 0;
    this.providers = new Map();
    for (const name of names) {
      this.providers.set(name, {
        workers: new Set(),
        // Of the thread that started last, null before the first one
        methods: null,
        // Calls by method, the last that no thread has refused
        kept: new Map(),
        // Calls that wait for answers
        pending: new Set(),
      });
    }
  }

  #find(name) {
    const provider = this.providers.get(name);
    if (provider) return provider;
    throw refusal(`No protocol provider "${name}" in package.json`);
  }

  // Nothing is left of an application without threads
  clear() {
    this.providers.clear();
  }

  remove(worker) {
    for (const { workers } of this.providers.values()) workers.delete(worker);
  }

  // The thread has started the provider, whose handler has these methods. It
  // serves when this has resolved and ends when this rejects
  async join(worker, { name, methods }) {
    const provider = this.#find(name);
    const { workers, kept, pending } = provider;
    provider.methods = methods;
    // Such a call came before any thread could check it. It was resolved, so
    // the start fails, but only once: no later call could replace it
    const unknown = [...kept.keys()].filter((key) => !methods.includes(key));
    for (const method of unknown) kept.delete(method);
    if (unknown.length > 0) throw noMethod(name, unknown[0]);
    const calls = [...kept.values(), ...pending];
    calls.sort((a, b) => a.number - b.number);
    const sent = calls.map((call) => this.#repeat(worker, call));
    // Later calls reach the thread after these
    if (this.links.has(worker)) workers.add(worker);
    try {
      await Promise.all(sent);
    } catch (error) {
      workers.delete(worker);
      throw error;
    }
  }

  // What another thread has refused is no reason to end this one
  async #repeat(worker, { request, answers }) {
    try {
      await this.#send(worker, request);
    } catch (error) {
      const { isRefused } = await answers;
      if (!isRefused) throw error;
    }
  }

  async call(request) {
    const { name, method } = request;
    const { workers, methods, kept, pending } = this.#find(name);
    const isAllowed = typeof method === 'string' && !RESERVED.includes(method);
    const isMissing = methods !== null && !methods.includes(method);
    if (!isAllowed || isMissing) throw noMethod(name, method);
    const sent = Array.from(workers, (worker) => this.#send(worker, request));
    const number = ++this.last;
    const call = { number, request, answers: waitAnswers(sent) };
    pending.add(call);
    const { isRefused, error } = await call.answers;
    pending.delete(call);
    // A call can end before an older one whose thread is gone
    const isLast = number > (kept.get(method)?.number ?? 0);
    // A value that a thread refuses would also stop those that start
    if (!isRefused && isLast) kept.set(method, call);
    if (error) throw error;
  }

  async #send(worker, request) {
    const link = this.links.get(worker);
    const limit = { timeout: ANSWER_MS };
    await link?.call('provider', 'call', request, limit);
  }
}

module.exports = { packArgs, listMethods, serveCalls, ProviderCalls };

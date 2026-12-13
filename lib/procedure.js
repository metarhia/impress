'use strict';

const { metarhia } = require('./deps.js');
const { Error, DomainError, Semaphore } = metarhia.metautil;

const EMPTY_CONTEXT = Object.freeze({});
const CLOSING = 'Application is shutting down';

const noop = () => {};

const unavailable = () => new Error(CLOSING, { code: 503 });

const timedOut = (timeout) => {
  const message = `Timeout of ${timeout}ms reached`;
  return new Error(message, { code: 'ETIMEOUT' });
};

const tooMany = () => new Error('Too many requests', { code: 429 });

class ClientLimit {
  constructor(limit) {
    this.limit = limit;
    this.counts = new WeakMap();
  }

  take(client) {
    const count = this.counts.get(client) ?? 0;
    if (count >= this.limit) return false;
    this.counts.set(client, count + 1);
    return true;
  }

  free(client) {
    const count = this.counts.get(client) ?? 0;
    if (count > 1) this.counts.set(client, count - 1);
    else this.counts.delete(client);
  }
}

const freeClients = (limits, client, count = limits.length) => {
  for (let i = count - 1; i >= 0; i--) limits[i].free(client);
};

// Application, unit and method limits are taken in that order and each must
// pass; a refusal gives back what was taken, in reverse, before any queue
const takeClients = (limits, client) => {
  for (let i = 0; i < limits.length; i++) {
    if (limits[i].take(client)) continue;
    freeClients(limits, client, i);
    throw tooMany();
  }
};

const release = (semaphores) => {
  for (let i = semaphores.length - 1; i >= 0; i--) semaphores[i].leave();
};

const limit = async (promise, timeout, own) => {
  let timer = null;
  const expired = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = timedOut(timeout);
      own.abort(error);
      reject(error);
    }, timeout);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
};

// Slots are taken in order and returned in reverse. A call that waited in a
// queue while the application began shutting down does not start.
const acquire = async (semaphores, application) => {
  if (application.finalization) throw unavailable();
  const held = [];
  try {
    for (let i = 0; i < semaphores.length; i++) {
      await semaphores[i].enter();
      held.push(semaphores[i]);
    }
    if (application.finalization) throw unavailable();
  } catch (error) {
    release(held);
    throw error;
  }
};

const createSchema = (definition, application) => {
  if (!definition) return null;
  const namespaces = application.schemas ? [application.schemas.model] : [];
  return metarhia.metaschema.Schema.from(definition, namespaces);
};

const checkSchema = (schema, value, kind) => {
  const { valid, errors } = schema.check(value);
  if (valid) return null;
  return new Error(`Invalid ${kind} type: ${errors.join('; ')}`);
};

class Procedure {
  constructor(script, methodName, application, exp = script(EMPTY_CONTEXT)) {
    this.exports = exp;
    this.script = script;
    this.methodName = methodName;
    this.application = application;
    this.method = null;
    if (typeof exp === 'object') this.method = exp[methodName];
    else if (typeof exp === 'function') this.method = exp;
    this.parameters = createSchema(exp.parameters, application);
    this.returns = createSchema(exp.returns, application);
    this.errors = exp.errors ?? null;
    this.semaphore = exp.queue ? new Semaphore(exp.queue) : null;
    this.caption = exp.caption ?? '';
    this.description = exp.description ?? '';
    this.access = exp.access ?? '';
    this.validate = exp.validate ?? null;
    const { timeouts } = application.config.network;
    this.timeout = (exp.timeout ?? timeouts.request) || 0;
    this.serializer = exp.serialize ?? null;
    this.protocols = exp.protocols ?? null;
    this.deprecated = exp.deprecated ?? false;
    this.assert = exp.assert ?? null;
    this.examples = exp.examples ?? null;
    this.protect = false;
  }

  semaphores() {
    const { semaphore } = this.application;
    return this.semaphore ? [semaphore, this.semaphore] : [semaphore];
  }

  enter() {
    return acquire(this.semaphores(), this.application);
  }

  leave() {
    release(this.semaphores());
  }

  invoke(context, args = {}) {
    const execute = () => this.execute(context, args);
    return this.application.calls.run(context, this.timeout, execute);
  }

  async execute(context, args) {
    const { parameters, validate, returns, errors } = this;
    const exp = this.script(context);
    const method = typeof exp === 'object' ? exp[this.methodName] : exp;
    if (parameters) {
      const error = checkSchema(parameters, args, 'parameters');
      if (error) return error;
    }
    if (validate) await validate(args);
    const result = await method(args);
    if (metarhia.metautil.isError(result)) {
      if (result instanceof DomainError) {
        const registered = this.exports.errors ?? null;
        const current = errors === registered ? exp.errors : errors;
        return result.toError(current ?? {});
      }
      return result;
    }
    if (returns) return checkSchema(returns, result, 'result') || result;
    return result;
  }
}

class Calls {
  constructor() {
    this.active = new Map();
    this.waiters = new Set();
    this.reason = null;
  }

  // Replaces context.signal with one that also follows the timeout and the
  // shutdown. The work keeps running after a timeout unless it honors it,
  // and stays counted until it settles. The signal follows only sources of
  // this call: a source that outlives the call keeps every composite alive
  // while a handler leaves a listener on it.
  async run(context, timeout, work) {
    if (this.reason) throw this.reason;
    const parent = context.signal ?? null;
    if (parent) parent.throwIfAborted();
    const own = new AbortController();
    const signals = parent ? [parent, own.signal] : [own.signal];
    context.signal = AbortSignal.any(signals);
    const promise = work();
    this.track(promise, own);
    if (!timeout) return promise;
    return limit(promise, timeout, own);
  }

  track(promise, own) {
    const record = promise.then(noop, noop);
    this.active.set(record, own);
    record.then(() => {
      this.active.delete(record);
      if (this.active.size > 0) return;
      for (const waiter of this.waiters) waiter();
    });
  }

  async drain(grace) {
    if (this.active.size === 0) return;
    let timer = null;
    let waiter = null;
    const idle = new Promise((resolve) => {
      waiter = resolve;
      this.waiters.add(waiter);
    });
    const expired = new Promise((resolve) => {
      timer = setTimeout(resolve, grace);
    });
    await Promise.race([idle, expired]);
    clearTimeout(timer);
    this.waiters.delete(waiter);
  }

  async terminate() {
    this.reason = unavailable();
    for (const own of this.active.values()) own.abort(this.reason);
    await Promise.all(this.active.keys());
  }
}

class ServiceProcedure {
  constructor(handler, access, application, limits, protect = false) {
    this.handler = handler;
    this.access = access;
    this.protect = protect;
    this.application = application;
    this.timeout = limits.timeout;
    this.queues = limits.queues;
    this.clients = limits.clients;
  }

  semaphores() {
    return [this.application.semaphore].concat(this.queues);
  }

  // A call without a client, such as an internal one, is not limited
  async enter(context) {
    const client = context?.client ?? null;
    if (client) takeClients(this.clients, client);
    try {
      await acquire(this.semaphores(), this.application);
    } catch (error) {
      if (client) freeClients(this.clients, client);
      throw error;
    }
  }

  leave(context) {
    release(this.semaphores());
    const client = context?.client ?? null;
    if (client) freeClients(this.clients, client);
  }

  invoke(context, args) {
    const execute = async () => this.handler(args, context);
    return this.application.calls.run(context, this.timeout, execute);
  }
}

module.exports = {
  EMPTY_CONTEXT,
  createSchema,
  checkSchema,
  Procedure,
  ServiceProcedure,
  ClientLimit,
  Calls,
  unavailable,
};

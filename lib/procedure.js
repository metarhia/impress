'use strict';

const { metarhia } = require('./deps.js');
const { Error, DomainError, getSignature } = metarhia.metautil;
const { Queue } = require('./queue.js');
const { unavailable } = require('./calls.js');

const EMPTY_CONTEXT = Object.freeze({});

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

class Endpoint {
  constructor(application, timeout, queues, clients = []) {
    this.application = application;
    this.timeout = timeout;
    this.queues = [...queues, application.semaphore];
    this.clients = clients;
  }

  // Reserve narrow limits first. Calls waiting for a busy method must
  // leave application and unit capacity available for other methods.
  async enter(context) {
    const { application, queues, clients } = this;
    if (application.finalization) throw unavailable();
    const client = context?.client;
    const signal = context?.signal;
    signal?.throwIfAborted();
    let counts = 0;
    let held = 0;
    try {
      if (client) {
        for (; counts < clients.length; counts++) clients[counts].take(client);
      }
      for (const queue of queues) {
        const wait = queue.take(signal, application.calls.pending);
        if (!wait) {
          held++;
          continue;
        }
        await wait;
        held++;
        signal?.throwIfAborted();
        if (application.finalization) throw unavailable();
      }
    } catch (error) {
      this.free(context, held, counts);
      throw error;
    }
  }

  free(context, held = this.queues.length, counts = this.clients.length) {
    const { queues, clients } = this;
    while (held > 0) queues[--held].leave();
    const client = context?.client;
    if (client) {
      while (counts > 0) clients[--counts].free(client);
    }
  }

  leave(context) {
    const call = this.application.calls.active.get(context);
    if (call) call.release = this;
    else this.free(context);
  }

  invoke(context, args) {
    const execute = () => this.execute(context, args);
    return this.application.calls.run(context, this.timeout, execute);
  }
}

class ServiceProcedure extends Endpoint {
  constructor(handler, access, application, limits, protect = false) {
    super(application, limits.timeout, limits.queues, limits.clients);
    this.handler = handler;
    this.access = access;
    this.protect = protect;
    this.signature = getSignature(handler);
  }

  async execute(context, args) {
    return this.handler(args, context);
  }
}

class Procedure extends Endpoint {
  constructor(script, methodName, application, exp = script(EMPTY_CONTEXT)) {
    const timeout =
      exp.timeout ?? application.config.network.timeouts.request ?? 0;
    super(application, timeout, exp.queue ? [new Queue(exp.queue)] : []);
    this.exports = exp;
    this.script = script;
    this.methodName = methodName;
    this.method = null;
    if (typeof exp === 'object') this.method = exp[methodName];
    else if (typeof exp === 'function') this.method = exp;
    this.parameters = createSchema(exp.parameters, application);
    this.returns = createSchema(exp.returns, application);
    this.access = exp.access === 'public' ? 'public' : 'session';
    this.protect = false;
  }

  async execute(context, args = {}) {
    const { parameters, returns } = this;
    if (parameters) {
      const error = checkSchema(parameters, args, 'parameters');
      if (error) return error;
    }
    const exp = this.script(context);
    const method = typeof exp === 'object' ? exp[this.methodName] : exp;
    if (exp.validate) {
      await exp.validate(args);
      context.signal.throwIfAborted();
    }
    const result = await method(args);
    if (result instanceof DomainError) return result.toError(exp.errors ?? {});
    if (metarhia.metautil.isError(result)) return result;
    if (returns) return checkSchema(returns, result, 'result') || result;
    return result;
  }
}

module.exports = {
  EMPTY_CONTEXT,
  createSchema,
  checkSchema,
  Procedure,
  ServiceProcedure,
};

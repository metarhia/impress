'use strict';

const { metarhia } = require('./deps.js');
const { Error, DomainError, getSignature, isError } = metarhia.metautil;
const { Queue } = require('./queue.js');
const { unavailable } = require('./calls.js');

const EMPTY_CONTEXT = Object.freeze({});
// The key of client limits that a call took, to free the same counts
const LIMIT_KEYS = new WeakMap();

const createSchema = (definition, application) => {
  if (!definition) return null;
  const namespaces = application.schemas ? [application.schemas.model] : [];
  return metarhia.metaschema.Schema.from(definition, namespaces);
};

const checkSchema = (schema, value, kind, code) => {
  const { valid, errors } = schema.check(value);
  if (valid) return null;
  return new Error(`Invalid ${kind} type: ${errors.join('; ')}`, { code });
};

class Endpoint {
  constructor(application, timeout, queues, clients = []) {
    this.application = application;
    this.timeout = timeout;
    this.queues = [...queues, application.semaphore];
    this.clients = clients;
    // { unit, method } as clients call it, set where the endpoint is named
    this.target = null;
  }

  // Reserve narrow limits first. Calls waiting for a busy method must
  // leave application and unit capacity available for other methods.
  async enter(context) {
    const { application, queues, clients } = this;
    if (application.finalization) throw unavailable();
    const signal = context?.signal;
    signal?.throwIfAborted();
    if (context?.session) this.checkSession(context);
    const key = this.limitKey(context);
    let counts = 0;
    let held = 0;
    try {
      if (key !== undefined) {
        LIMIT_KEYS.set(context, key);
        for (; counts < clients.length; counts++) clients[counts].take(key);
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

  // Public methods stay available to sign in again
  checkSession(context) {
    const { auth } = this.application;
    const { session, client } = context;
    if (!auth?.isSessionExpired) return;
    if (!auth.isSessionExpired(session)) return void auth.touchSession(session);
    client.finalizeSession();
    context.session = null;
    if (this.access !== 'session') return;
    throw new Error('Session expired', { code: 403 });
  }

  // Calls of one account, IPv4 address or IPv6 /64 share the client limits
  limitKey(context) {
    const isLimited = Boolean(context?.client) && this.clients.length > 0;
    return isLimited ? this.application.limitKey(context) : undefined;
  }

  free(context, held = this.queues.length, counts = this.clients.length) {
    const { queues, clients } = this;
    while (held > 0) queues[--held].leave();
    const key = LIMIT_KEYS.get(context);
    if (key === undefined) return;
    LIMIT_KEYS.delete(context);
    while (counts > 0) clients[--counts].free(key);
  }

  leave(context) {
    // The call could also have started the session
    const session = context?.client?.session;
    if (session) this.application.auth?.touchSession?.(session);
    const call = this.application.calls.active.get(context);
    if (call) call.release = this;
    else this.free(context);
  }

  // Metacom keeps the text of returned errors and hides that of thrown
  // ones without a numeric code
  invoke(context, args) {
    const execute = () => this.execute(context, args);
    const guarded = () => this.guarded(context, args);
    const work = this.application.guard ? guarded : execute;
    return this.application.calls.run(context, this.timeout, work);
  }

  // The guard of the application decides before the arguments are checked.
  // Nothing lets the call run, an error is its answer, anything else a fault
  async guarded(context, args) {
    const { guard } = this.application;
    const denial = await guard(context, this.target, args);
    if (isError(denial)) return denial;
    if (denial !== null && denial !== undefined) {
      throw new TypeError('A guard returns an error or nothing');
    }
    context.signal.throwIfAborted();
    return this.execute(context, args);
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
  // The default client limit of services.js covers API files too
  constructor(script, methodName, application, exp = script(EMPTY_CONTEXT)) {
    const timeout = exp.timeout ?? application.timeouts.request ?? 0;
    const queues = exp.queue ? [new Queue(exp.queue)] : [];
    const limit = application.services.clientLimit();
    super(application, timeout, queues, limit ? [limit] : []);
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
      const error = checkSchema(parameters, args, 'parameters', 400);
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
    if (!returns) return result;
    // A result that does not match is a fault of the server
    const error = checkSchema(returns, result, 'result');
    if (error) throw error;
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

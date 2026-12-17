'use strict';

const { isNativeError } = require('node:util').types;

const metautil = require('metautil');
const { isMetacomError } = require('metacom');

const { metarhia } = require('./deps.js');
// Clients see the signatures, so the copy of Impress reads them
const { getSignature } = metautil;
const { Error, DomainError } = metarhia.metautil;
const { createQueue } = require('./queue.js');
const { isTimeoutText } = require('./calls.js');
const { isListed } = require('./protection.js');
const contract = require('../schemas/contracts/service.js');

// Codes that Metacom shows with the text of an error, as it does numeric ones
const SHOWN_CODES = ['ETIMEOUT', 'EPROTECTION'];
const EMPTY_CONTEXT = Object.freeze({});
// Mismatches named in one message, and its length
const MAX_MISMATCHES = 10;
const MAX_MISMATCH_TEXT = 1000;

// By type: data of a client can have any fields. Errors that the context of
// the application creates are not instances of the class here
const isError = (value) =>
  value instanceof global.Error || isNativeError(value);

// The class of an error does not tell who wrote its text, Metacom makes ones
// with the text of another server too. Jobs of other threads end with the
// text of Impress, which holds no more than the timeout of a method tells
const isKnown = (error) =>
  isMetacomError(error) || isTimeoutText(error.message);

const createSchema = (definition, application) => {
  if (!definition) return null;
  const model = application.schemas?.model;
  const namespaces = model ? [model] : [];
  return metarhia.metaschema.Schema.from(definition, namespaces);
};

const describeMismatches = (errors) => {
  const named = errors.slice(0, MAX_MISMATCHES).join('; ');
  const text = named.slice(0, MAX_MISMATCH_TEXT);
  const rest = errors.length - MAX_MISMATCHES;
  return rest > 0 ? `${text}; and ${rest} more` : text;
};

const checkSchema = (schema, value, kind, code) => {
  const { valid, errors } = schema.check(value);
  if (valid) return null;
  const mismatches = describeMismatches(errors);
  const error = new Error(`Invalid ${kind} type: ${mismatches}`, { code });
  // The message holds names of fields that a client has sent. It gets them
  // back as they are, the log gets the stack
  error.stack = metautil.errorToLog(error);
  return error;
};

// The log shows where the original comes from
const wrapError = (error, code) => {
  const outer = new Error(error.message, { code, cause: error });
  if (error.stack) outer.stack = error.stack;
  return outer;
};

// Metacom can tell an error by the name of its class, any class may be used
const nameError = (value) => {
  if (!isError(value) || metautil.isError(value)) return value;
  return wrapError(value, value.code);
};

// The application may have its own copy of Metautil beside that of Impress
const isOwnError = (error) =>
  error instanceof Error || error instanceof metautil.Error;

// Metacom shows the text of an error with a numeric code or one of its own.
// Exceptions of the platform and of drivers can have such codes too, their
// text is for the log only. The reason of the call's own signal is passed on
// as it is
const withoutForeignCode = (error, signal) => {
  const code = error?.code;
  const isSystem = SHOWN_CODES.includes(code);
  const isShown = typeof code === 'number' || isSystem;
  if (!isShown || isOwnError(error)) return error;
  if (signal?.aborted && error === signal.reason) return error;
  if (isSystem && isKnown(error)) return error;
  return wrapError(error);
};

class Endpoint {
  constructor(application, timeout, queues, clients) {
    this.application = application;
    this.timeout = timeout;
    this.queues = [...queues, application.semaphore];
    this.clients = clients;
    this.protect = false;
    // { unit, method } as clients call it
    this.target = null;
  }

  // The configured list selects endpoints by the name clients call
  assign(unit, method) {
    this.target = Object.freeze({ unit, method });
    if (isListed(this.application.config, unit, method)) this.protect = true;
    return this;
  }

  // Reserve narrow limits first. Calls waiting for a busy method must
  // leave application and unit capacity available for other methods.
  async enter(context) {
    const { application, clients, queues } = this;
    const call = application.calls.open(context);
    try {
      this.checkSession(context);
      if (context.client && clients.length > 0) {
        call.count(clients, application.limitKey(context));
      }
      let hasWaited = false;
      for (const queue of queues) {
        const wait = call.occupy(queue);
        if (!wait) continue;
        await wait;
        hasWaited = true;
      }
      if (hasWaited) this.checkSession(context);
    } catch (error) {
      application.calls.leave(context);
      throw withoutForeignCode(error, context.signal);
    }
  }

  // A connection can lose or replace its session while a call waits. The
  // call never takes over the new session, and the new one stays intact.
  // Public methods run without a session, so they can sign in again.
  checkSession(context) {
    const { session, client } = context;
    if (!session) return;
    const { auth } = this.application;
    const isAttached = client.session?.token === session.token;
    if (isAttached && (!auth?.useSession || auth.useSession(session))) return;
    if (isAttached) client.finalizeSession();
    context.session = null;
    if (this.access === 'public') return;
    throw new Error('Session expired', { code: 403 });
  }

  leave(context) {
    const { auth, calls } = this.application;
    // The call could also have started the session
    const session = context.client?.session;
    if (session) auth?.useSession?.(session);
    calls.leave(context);
  }

  // Metacom keeps the text of returned errors and hides that of thrown
  // ones without a numeric code. A call without arguments has none to read,
  // so its method gets an empty object
  async invoke(context, data) {
    const args = data ?? {};
    const execute = () => this.execute(context, args);
    const guarded = () => this.guarded(context, args);
    const work = this.application.guard ? guarded : execute;
    try {
      const { calls } = this.application;
      return nameError(await calls.run(context, this.timeout, work));
    } catch (error) {
      throw withoutForeignCode(error, context.signal);
    }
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
    // A guard can wait as long as a queue does
    this.checkSession(context);
    return this.execute(context, args);
  }
}

class ServiceProcedure extends Endpoint {
  constructor(handler, access, application, limits) {
    super(application, limits.timeout, limits.queues, limits.clients);
    this.handler = handler;
    this.access = access;
    this.signature = getSignature(handler);
  }

  async execute(context, args) {
    return this.handler(args, context);
  }
}

class Procedure extends Endpoint {
  // The default client limit of services.js covers API files too
  constructor(script, methodName, application, exp = script(EMPTY_CONTEXT)) {
    const own = {
      timeout: exp.timeout ?? undefined,
      queue: exp.queue ?? undefined,
    };
    contract.check(contract.limits, own, 'method');
    const timeout = own.timeout ?? application.timeouts.request ?? 0;
    const queues = own.queue ? [createQueue(own.queue)] : [];
    super(application, timeout, queues, application.services.clientLimits());
    this.exports = exp;
    this.script = script;
    this.methodName = methodName;
    this.method = null;
    if (typeof exp === 'object') this.method = exp[methodName];
    else if (typeof exp === 'function') this.method = exp;
    const isCallable = typeof this.method === 'function';
    this.signature = isCallable ? getSignature(this.method) : null;
    this.parameters = createSchema(exp.parameters, application);
    this.returns = createSchema(exp.returns, application);
    this.access = exp.access === 'public' ? 'public' : 'session';
  }

  async execute(context, args) {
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
    if (isError(result)) return result;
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

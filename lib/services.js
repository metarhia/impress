'use strict';

const { isHashObject, KeyedSemaphore } = require('metautil');
const { registration, check } = require('../schemas/contracts/service.js');
const { SharedQueue } = require('./queue.js');
const { ClientLimit } = require('./calls.js');
const { ServiceProcedure } = require('./procedure.js');

// Calls in flight of one visitor when services.js does not say otherwise
const CLIENT_LIMIT = 256;

const own = (object, key) =>
  object && Object.hasOwn(object, key) ? object[key] : undefined;

// Keep access and protection settings even when provided by class getters.
const readOptions = (options) => {
  if (!isHashObject(options)) return options;
  const { access, protect, ...extra } = options;
  return { access, protect, ...extra };
};

// Queues and counts are kept by the name of their scope: '' for the whole
// application, a unit or unit/method. Registrations of a name share them.
class Services {
  constructor(application) {
    this.application = application;
    this.units = new Map();
    this.queues = new KeyedSemaphore();
    this.counts = new Map();
  }

  // The limit for all calls of a visitor, API files and discovery included
  clientLimits() {
    const limit = this.application.config.services?.client ?? CLIENT_LIMIT;
    return limit ? [new ClientLimit(this.counts, '', limit)] : [];
  }

  limits(unit, name) {
    const { config, timeouts } = this.application;
    const { services } = config;
    const group = own(services?.units, unit);
    const method = own(group?.methods, name);
    const scope = `${unit}/${name}`;
    const timeout =
      method?.timeout ??
      group?.timeout ??
      services?.timeout ??
      timeouts.request;
    const queues = [];
    const addQueue = (name, options) => {
      if (options) queues.push(new SharedQueue(this.queues, name, options));
    };
    addQueue(scope, method?.queue);
    addQueue(unit, group?.queue ?? services?.queue);
    const clients = this.clientLimits();
    const addClient = (name, limit) => {
      if (limit) clients.push(new ClientLimit(this.counts, name, limit));
    };
    addClient(unit, group?.client);
    addClient(scope, method?.client);
    return { timeout, queues, clients };
  }

  register(unit, source, settings) {
    // A getter may return a different handler on a second read.
    const methods = isHashObject(source) ? { ...source } : source;
    const options = readOptions(settings);
    check(registration, { unit, methods, options }, 'service');
    const { access = 'public', protect = false } = options;
    const entries = new Map();
    for (const [name, handler] of Object.entries(methods)) {
      const limits = this.limits(unit, name);
      const { application } = this;
      const proc = new ServiceProcedure(handler, access, application, limits);
      proc.protect = protect;
      entries.set(name, proc.assign(unit, name));
    }
    const registered = this.units.get(unit) ?? new Map();
    for (const [name, proc] of entries) registered.set(name, proc);
    this.units.set(unit, registered);
    return () => {
      for (const [name, proc] of entries) {
        if (registered.get(name) === proc) registered.delete(name);
      }
      entries.clear();
      if (!registered.size && this.units.get(unit) === registered) {
        this.units.delete(unit);
      }
    };
  }

  get(unit, name) {
    return this.units.get(unit)?.get(name);
  }

  signatures(unit) {
    const result = {};
    for (const [name, proc] of this.units.get(unit) ?? []) {
      result[name] = proc.signature;
    }
    return result;
  }
}

module.exports = { Services };

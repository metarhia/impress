'use strict';

const { isHashObject } = require('metautil');
const { registration, check } = require('../schemas/contracts/service.js');
const { Queue } = require('./queue.js');
const { ClientLimit } = require('./calls.js');
const { ServiceProcedure } = require('./procedure.js');
const { isListed } = require('./protection.js');

const own = (object, key) =>
  object && Object.hasOwn(object, key) ? object[key] : undefined;

// Keep access and protection settings even when provided by class getters.
const readOptions = (options) => {
  if (!isHashObject(options)) return options;
  const { access, protect, ...extra } = options;
  return { access, protect, ...extra };
};

// Replacing a handler must preserve its in-flight limits.
const shared = (map, key, value, Type) => {
  if (!value) return null;
  if (!map.has(key)) map.set(key, new Type(value));
  return map.get(key);
};

class Services {
  constructor(application) {
    this.application = application;
    this.units = new Map();
    this.queues = new Map();
    this.clients = new Map();
  }

  // The limit for all calls of a visitor, API files and discovery included
  clientLimit() {
    const limit = this.application.config.services?.client;
    return shared(this.clients, '', limit, ClientLimit);
  }

  limits(unit, name) {
    const { config, timeouts } = this.application;
    const { services } = config;
    const group = own(services?.units, unit);
    const method = own(group?.methods, name);
    const key = `${unit}/${name}`;
    const timeout =
      method?.timeout ??
      group?.timeout ??
      services?.timeout ??
      timeouts.request;
    const queues = [
      shared(this.queues, key, method?.queue, Queue),
      shared(this.queues, unit, group?.queue ?? services?.queue, Queue),
    ].filter(Boolean);
    const clients = [
      this.clientLimit(),
      shared(this.clients, unit, group?.client, ClientLimit),
      shared(this.clients, key, method?.client, ClientLimit),
    ].filter(Boolean);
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
      const selected = protect || isListed(this.application.config, unit, name);
      const proc = new ServiceProcedure(
        handler,
        access,
        this.application,
        limits,
        selected,
      );
      proc.target = Object.freeze({ unit, method: name });
      entries.set(name, proc);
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

  signatures(unit, files) {
    const registered = this.units.get(unit);
    if (!registered) return files;
    const result = { ...files };
    for (const [name, proc] of registered) result[name] = proc.signature;
    return result;
  }
}

module.exports = { Services };

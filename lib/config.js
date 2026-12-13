'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { isHashObject } = require('metautil');
const { loadSchema } = require('metaschema');

const CONFIG_SECTIONS = [
  'log',
  'scale',
  'server',
  'network',
  'lifecycle',
  'scheduler',
  'workers',
  'sessions',
  'services',
  'protection',
];

const OPTIONAL_SECTION = {
  services: true,
  protection: true,
};

const REQUIRED_SECTION = {
  network: true,
  lifecycle: true,
  scheduler: true,
  workers: true,
};

const MOVED_SERVER_KEYS = {
  nagle: 'network.js',
  queue: 'network.js',
  timeouts: 'network.js and lifecycle.js',
  scheduler: 'scheduler.js',
  workers: 'workers.js',
  services: 'server.js groups',
};

const ON_GROUP_KEYS = {
  host: true,
  ports: true,
  protocol: true,
  balancer: true,
  cors: true,
};

const GROUP_FIELDS = {
  host: true,
  ports: true,
  transports: true,
  protocols: true,
  tls: true,
  domains: true,
  application: true,
  balance: true,
  redirect: true,
  nagle: true,
  timeouts: true,
  queue: true,
  cors: true,
  owner: true,
};

const PROTOCOLS = {
  'http/1.1': { transports: ['tcp'] },
  h2: { transports: ['tcp'] },
  'stun.turn': { transports: ['udp', 'tcp'] },
  'stun.nat-discovery': { transports: ['udp', 'tcp'] },
};

const BUILTIN_PROTOCOLS = {
  'http/1.1': true,
  h2: true,
};

const GROUP_MARKS = {
  ports: true,
  protocols: true,
  transports: true,
  tls: true,
  domains: true,
  application: true,
  balance: true,
  redirect: true,
};

const TIMER_MAX = 2147483647;
const TIMEOUT_FIELDS = ['bind', 'request'];
const QUEUE_FIELDS = ['concurrency', 'size', 'timeout'];
const TRANSPORTS = ['tcp', 'udp'];
const PORT_MAX = 65535;

let configSchemas = null;

const isGroupValue = (value) => {
  if (!isHashObject(value)) return false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    if (Object.hasOwn(GROUP_MARKS, keys[i])) return true;
  }
  return false;
};

const isLegacyEntry = (key, value) => {
  const moved = Object.hasOwn(MOVED_SERVER_KEYS, key);
  const onGroup = Object.hasOwn(ON_GROUP_KEYS, key);
  return (moved || onGroup) && !isGroupValue(value);
};

const isAbsent = (data) => data === undefined || data === null;

const isPort = (value) => {
  const integer = Number.isInteger(value);
  const inRange = value >= 0 && value <= PORT_MAX;
  return integer && inRange;
};

const groupWhere = (name, loc) => `in group "${name}" in ${loc}`;

const hasNumbers = (value, fields) => {
  if (!isHashObject(value)) return false;
  for (let i = 0; i < fields.length; i++) {
    if (typeof value[fields[i]] !== 'number') return false;
  }
  return true;
};

const stringList = (value) => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') return false;
  }
  return true;
};

const defaultTransports = (protocols) => {
  const list = [];
  for (let i = 0; i < protocols.length; i++) {
    const known = PROTOCOLS[protocols[i]];
    if (!known) continue;
    const transports = known.transports;
    for (let j = 0; j < transports.length; j++) {
      const transport = transports[j];
      if (list.includes(transport)) continue;
      list.push(transport);
    }
  }
  return list;
};

const namedProtocol = (protocols) => {
  for (let i = 0; i < protocols.length; i++) {
    if (Object.hasOwn(PROTOCOLS, protocols[i])) return true;
  }
  return false;
};

const httpProtocol = (protocols) => {
  for (let i = 0; i < protocols.length; i++) {
    if (Object.hasOwn(BUILTIN_PROTOCOLS, protocols[i])) return true;
  }
  return false;
};

const readJson = (file) => {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(text);
  } catch {
    // ignore
    return null;
  }
};

const protocolsOf = (pkg) => {
  const meta = pkg.metarhia;
  if (!isHashObject(meta)) return [];
  const listed = meta.protocols;
  if (!Array.isArray(listed)) return [];
  const protocols = [];
  for (let i = 0; i < listed.length; i++) {
    const id = listed[i];
    const usable = typeof id === 'string' && id !== '';
    if (!usable || protocols.includes(id)) continue;
    protocols.push(id);
  }
  return protocols;
};

const addOwner = (owners, id, name) => {
  const current = owners.get(id);
  if (current) {
    current.push(name);
    return;
  }
  owners.set(id, [name]);
};

const loadProviders = (root) => {
  const providers = [];
  const owners = new Map();
  const file = path.join(root, 'package.json');
  const app = readJson(file);
  const declared = app && isHashObject(app.dependencies);
  const names = declared ? Object.keys(app.dependencies) : [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const pkgFile = path.join(root, 'node_modules', name, 'package.json');
    const pkg = readJson(pkgFile);
    if (!pkg) continue;
    const protocols = protocolsOf(pkg);
    if (protocols.length === 0) continue;
    providers.push({ name, protocols });
    for (let j = 0; j < protocols.length; j++) {
      addOwner(owners, protocols[j], name);
    }
  }
  return { providers, owners };
};

const quoteList = (names) => names.map((name) => `"${name}"`).join(' and ');

const providerMessages = (owners) => {
  const messages = [];
  for (const id of owners.keys()) {
    const names = owners.get(id);
    if (names.length < 2) continue;
    const who = quoteList(names);
    const text = `Protocol "${id}" is provided by ${who} in package.json`;
    messages.push(text);
  }
  return messages;
};

const overlaps = (groupProtocols, provided) => {
  const ids = [];
  for (let i = 0; i < provided.length; i++) {
    const id = provided[i];
    if (Object.hasOwn(BUILTIN_PROTOCOLS, id)) continue;
    if (!groupProtocols.includes(id)) continue;
    ids.push(id);
  }
  return ids;
};

const assignProviders = (threads, providers) => {
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    const matched = [];
    for (let j = 0; j < threads.length; j++) {
      const thread = threads[j];
      if (thread.balance) continue;
      const protocols = overlaps(thread.protocols, provider.protocols);
      if (protocols.length === 0) continue;
      matched.push({ thread, protocols });
    }
    const count = matched.length;
    for (let j = 0; j < count; j++) {
      const item = matched[j];
      const name = provider.name;
      const protocols = item.protocols;
      const index = j;
      const record = { name, protocols, index, count };
      item.thread.providers.push(record);
    }
  }
};

const resolveApplication = (group) => {
  if (typeof group.application === 'boolean') return group.application;
  const protocols = group.protocols;
  const routed = group.balance !== undefined || group.redirect !== undefined;
  if (!Array.isArray(protocols)) return false;
  return httpProtocol(protocols) && !routed;
};

const legacyMessage = (key, loc) => {
  if (Object.hasOwn(MOVED_SERVER_KEYS, key)) {
    const target = MOVED_SERVER_KEYS[key];
    return `${key} moved to ${target} in ${loc}`;
  }
  return `${key} belongs on a group in ${loc}`;
};

const unknownFields = (group, where, messages) => {
  const keys = Object.keys(group);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (Object.hasOwn(GROUP_FIELDS, key)) continue;
    messages.push(`Field "${key}" is not expected ${where}`);
  }
};

const portList = (entry) => {
  if (isPort(entry)) return [entry];
  if (!Array.isArray(entry) || entry.length === 0) return null;
  for (let i = 0; i < entry.length; i++) {
    if (!isPort(entry[i])) return null;
  }
  return entry;
};

const collectPorts = (group, name, loc, seen, messages) => {
  const where = groupWhere(name, loc);
  const entries = group.ports;
  if (!Array.isArray(entries) || entries.length === 0) {
    messages.push(`ports is required ${where}`);
    return;
  }
  for (let i = 0; i < entries.length; i++) {
    const ports = portList(entries[i]);
    if (!ports) {
      const text = 'ports entry must be a port or an array of ports';
      messages.push(`${text} ${where}`);
      continue;
    }
    for (let j = 0; j < ports.length; j++) {
      const port = ports[j];
      if (seen.has(port)) {
        messages.push(`Port ${port} is repeated ${where}`);
        continue;
      }
      seen.add(port);
    }
  }
};

const readProtocols = (group, where, owners, messages) => {
  const protocols = group.protocols;
  if (!Array.isArray(protocols) || protocols.length === 0) {
    messages.push(`protocols is required ${where}`);
    return [];
  }
  for (let i = 0; i < protocols.length; i++) {
    const id = protocols[i];
    if (typeof id !== 'string' || id === '') {
      messages.push(`Unknown protocol "${id}" ${where}`);
      continue;
    }
    if (Object.hasOwn(BUILTIN_PROTOCOLS, id)) continue;
    if (owners.has(id)) continue;
    if (Object.hasOwn(PROTOCOLS, id)) {
      const text = `No provider for protocol "${id}"`;
      messages.push(`${text} ${where}`);
      continue;
    }
    messages.push(`Unknown protocol "${id}" ${where}`);
  }
  return protocols;
};

const readTransports = (group, protocols, where, messages) => {
  if (group.transports === undefined) return defaultTransports(protocols);
  const list = group.transports;
  if (!Array.isArray(list) || list.length === 0) {
    messages.push(`transports must list tcp or udp ${where}`);
    return [];
  }
  for (let i = 0; i < list.length; i++) {
    const id = list[i];
    if (TRANSPORTS.includes(id)) continue;
    messages.push(`Unknown transport "${id}" ${where}`);
  }
  return list;
};

const checkTls = (group, transports, protocols, where, messages) => {
  if (group.tls !== undefined && typeof group.tls !== 'boolean') {
    messages.push(`tls must be boolean ${where}`);
  }
  const tcp = transports.includes('tcp');
  if (group.tls === true && !tcp) {
    messages.push(`tls requires tcp ${where}`);
  }
  if (group.domains === undefined) return;
  if (!tcp) messages.push(`domains requires tcp ${where}`);
  if (!namedProtocol(protocols)) {
    messages.push(`domains requires a named protocol ${where}`);
  }
  if (!stringList(group.domains)) {
    messages.push(`domains must be an array of strings ${where}`);
  }
};

const isGroup = (server, name) => {
  if (!Object.hasOwn(server, name)) return false;
  const value = server[name];
  if (isLegacyEntry(name, value)) return false;
  return isHashObject(value);
};

const checkLinks = (group, server, where, messages) => {
  const balance = group.balance;
  const redirect = group.redirect;
  const hasBalance = balance !== undefined;
  const hasRedirect = redirect !== undefined;
  if (hasBalance && hasRedirect) {
    const text = 'balance and redirect cannot be combined';
    messages.push(`${text} ${where}`);
  }
  if (hasBalance && typeof balance !== 'string') {
    messages.push(`balance must name a group ${where}`);
  }
  if (typeof balance === 'string' && !isGroup(server, balance)) {
    messages.push(`Unknown balance target "${balance}" ${where}`);
  }
  if (!hasRedirect || redirect === 'https') return;
  messages.push(`Unknown redirect "${redirect}" ${where}`);
};

const checkScalars = (group, where, messages) => {
  if (group.host !== undefined && typeof group.host !== 'string') {
    messages.push(`host must be a string ${where}`);
  }
  const application = group.application;
  if (application !== undefined && typeof application !== 'boolean') {
    messages.push(`application must be boolean ${where}`);
  }
  if (group.nagle !== undefined && typeof group.nagle !== 'boolean') {
    messages.push(`nagle must be boolean ${where}`);
  }
  const timeouts = group.timeouts;
  const queue = group.queue;
  if (timeouts !== undefined && !hasNumbers(timeouts, TIMEOUT_FIELDS)) {
    messages.push(`timeouts must set bind and request ${where}`);
  }
  if (queue !== undefined && !hasNumbers(queue, QUEUE_FIELDS)) {
    const text = 'queue must set concurrency, size, and timeout';
    messages.push(`${text} ${where}`);
  }
  if (group.cors === undefined) return;
  if (!isHashObject(group.cors)) {
    messages.push(`cors must be an object ${where}`);
    return;
  }
  const origin = group.cors.origin;
  if (origin !== undefined && typeof origin !== 'string') {
    messages.push(`cors.origin must be a string ${where}`);
  }
};

const checkOwner = (group, where, messages) => {
  if (group.owner === undefined) return;
  if (typeof group.owner !== 'boolean') {
    messages.push(`owner must be boolean ${where}`);
    return;
  }
  if (group.owner === false) return;
  const routed = group.balance !== undefined || group.redirect !== undefined;
  const served = resolveApplication(group);
  if (routed) {
    messages.push(`owner cannot be combined with balance or redirect ${where}`);
  } else if (!served) {
    messages.push(`owner requires an application group ${where}`);
  }
  const ports = group.ports;
  if (!Array.isArray(ports) || ports.length === 1) return;
  const text = 'owner needs exactly one ports entry, which is one thread';
  messages.push(`${text} ${where}`);
};

const ownerMessages = (data, loc) => {
  const names = [];
  const keys = Object.keys(data);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (isLegacyEntry(key, data[key])) continue;
    if (isHashObject(data[key]) && data[key].owner === true) names.push(key);
  }
  if (names.length < 2) return [];
  const listed = quoteList(names);
  return [`Only one group can be the owner, found ${listed} in ${loc}`];
};

const groupMessages = (name, group, server, seen, loc, owners) => {
  const where = groupWhere(name, loc);
  if (!isHashObject(group)) {
    return [`group "${name}" must be an object in ${loc}`];
  }
  const messages = [];
  unknownFields(group, where, messages);
  const protocols = readProtocols(group, where, owners, messages);
  const transports = readTransports(group, protocols, where, messages);
  collectPorts(group, name, loc, seen, messages);
  checkTls(group, transports, protocols, where, messages);
  checkLinks(group, server, where, messages);
  checkScalars(group, where, messages);
  checkOwner(group, where, messages);
  return messages;
};

const serverConfigErrors = (data, loc, owners) => {
  if (isAbsent(data)) return [];
  if (!isHashObject(data)) {
    return [`server.js must define groups in ${loc}`];
  }
  const messages = [];
  const seen = new Set();
  const keys = Object.keys(data);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (isLegacyEntry(key, data[key])) {
      messages.push(legacyMessage(key, loc));
      continue;
    }
    const found = groupMessages(key, data[key], data, seen, loc, owners);
    for (let j = 0; j < found.length; j++) messages.push(found[j]);
  }
  const extra = ownerMessages(data, loc);
  for (let i = 0; i < extra.length; i++) messages.push(extra[i]);
  return messages;
};

const flattenPorts = (entries) => {
  const ports = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (typeof entry === 'number') {
      ports.push(entry);
      continue;
    }
    for (let j = 0; j < entry.length; j++) ports.push(entry[j]);
  }
  return ports;
};

const normalizeGroup = (name, group, network) => {
  const protocols = group.protocols.slice();
  const explicit = group.transports;
  const transports = explicit ? explicit.slice() : defaultTransports(protocols);
  const host = group.host ?? '0.0.0.0';
  const tls = group.tls === true;
  const listed = group.domains;
  const domains = Array.isArray(listed) ? listed.slice() : [];
  const balance = group.balance ?? null;
  const redirect = group.redirect ?? null;
  const application = resolveApplication(group) && balance === null;
  const cors = group.cors ?? null;
  const nagle = group.nagle ?? network.nagle;
  const timeouts = group.timeouts ?? network.timeouts;
  const queue = group.queue ?? network.queue;
  const owner = group.owner === true;
  return {
    name,
    host,
    ports: group.ports,
    protocols,
    transports,
    tls,
    domains,
    application,
    cors,
    nagle,
    timeouts,
    queue,
    balance,
    redirect,
    owner,
  };
};

const threadOf = (group, ports, target, runTests) => ({
  group: group.name,
  ports,
  protocols: group.protocols,
  transports: group.transports,
  tls: group.tls,
  domains: group.domains,
  host: group.host,
  cors: group.cors,
  nagle: group.nagle,
  timeouts: group.timeouts,
  queue: group.queue,
  application: group.application,
  balance: group.balance,
  redirect: group.redirect,
  owner: group.owner,
  runTests,
  target,
  providers: [],
});

const planThreads = (server, network, providers = []) => {
  const source = isHashObject(server) ? server : {};
  const groups = new Map();
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (isLegacyEntry(key, source[key])) continue;
    groups.set(key, normalizeGroup(key, source[key], network));
  }
  const threads = [];
  let testsAssigned = false;
  for (const group of groups.values()) {
    const entries = group.ports;
    let target = null;
    if (group.balance) {
      const balanced = groups.get(group.balance);
      const protocol = balanced.tls ? 'https' : 'http';
      target = { protocol, ports: flattenPorts(balanced.ports) };
    }
    for (let j = 0; j < entries.length; j++) {
      const entry = entries[j];
      const ports = typeof entry === 'number' ? [entry] : entry.slice();
      const runTests = group.application && !testsAssigned;
      if (runTests) testsAssigned = true;
      threads.push(threadOf(group, ports, target, runTests));
    }
  }
  assignProviders(threads, providers);
  return threads;
};

const isCount = (value) => Number.isInteger(value) && value >= 0;

const isDuration = (value) => isCount(value) && value <= TIMER_MAX;

const checkDuration = (value, name, messages) => {
  if (value === undefined || isDuration(value)) return;
  messages.push(`${name} must be an integer from 0 to ${TIMER_MAX}`);
};

const checkClient = (value, name, messages) => {
  if (value === undefined) return;
  if (isCount(value) && value >= 1 && value <= TIMER_MAX) return;
  messages.push(`${name} must be an integer from 1 to ${TIMER_MAX}`);
};

const checkQueue = (queue, name, messages) => {
  if (queue === undefined) return;
  if (!isCount(queue.concurrency) || queue.concurrency < 1) {
    messages.push(`${name}.concurrency must be an integer from 1`);
  }
  if (!isCount(queue.size)) {
    messages.push(`${name}.size must be a non-negative integer`);
  }
  checkDuration(queue.timeout, `${name}.timeout`, messages);
};

const isName = (name) => {
  const hasSeparator = name.includes('.') || name.includes('/');
  return name !== '' && !hasSeparator;
};

const checkObject = (value, name, messages) => {
  if (value === undefined || isHashObject(value)) return true;
  messages.push(`${name} must be an object`);
  return false;
};

const shapeNames = (value, name, kind, messages) => {
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    if (isName(keys[i])) continue;
    const text = `${kind} name "${keys[i]}" must not be empty or contain`;
    messages.push(`${text} "." or "/" in ${name}`);
  }
};

const shapeLimits = (limits, name, messages) => {
  if (!checkObject(limits, name, messages)) return;
  checkObject(limits.queue, `${name}.queue`, messages);
};

const shapeMethods = (methods, name, messages) => {
  if (!checkObject(methods, name, messages) || methods === undefined) return;
  shapeNames(methods, name, 'method', messages);
  const keys = Object.keys(methods);
  for (let i = 0; i < keys.length; i++) {
    shapeLimits(methods[keys[i]], `${name}.${keys[i]}`, messages);
  }
};

const shapeUnits = (units, messages) => {
  if (!checkObject(units, 'units', messages) || units === undefined) return;
  shapeNames(units, 'units', 'unit', messages);
  const keys = Object.keys(units);
  for (let i = 0; i < keys.length; i++) {
    const unit = units[keys[i]];
    const name = `units.${keys[i]}`;
    shapeLimits(unit, name, messages);
    if (isHashObject(unit)) {
      shapeMethods(unit.methods, `${name}.methods`, messages);
    }
  }
};

// Absent and null differ: an absent queue is not set, a null one is an error
const shapeMessages = (services) => {
  const messages = [];
  if (!isHashObject(services)) return ['services.js must define an object'];
  shapeLimits(services, 'services', messages);
  shapeUnits(services.units, messages);
  return messages;
};

const checkLimits = (limits, name, bound, messages) => {
  checkDuration(limits.timeout, `${name}.timeout`, messages);
  checkClient(limits.client, `${name}.client`, messages);
  checkQueue(limits.queue, `${name}.queue`, messages);
  if (limits.timeout !== 0 || bound) return;
  messages.push(`${name}.timeout 0 needs a queue to bound concurrency`);
};

const checkMethods = (methods, name, bound, messages) => {
  if (methods === undefined) return;
  const keys = Object.keys(methods);
  for (let i = 0; i < keys.length; i++) {
    const limits = methods[keys[i]];
    const path = `${name}.${keys[i]}`;
    checkLimits(limits, path, bound || limits.queue !== undefined, messages);
  }
};

const checkUnits = (units, services, messages) => {
  if (units === undefined) return;
  const keys = Object.keys(units);
  for (let i = 0; i < keys.length; i++) {
    const unit = units[keys[i]];
    const path = `units.${keys[i]}`;
    const queued = unit.queue ?? services.queue;
    const bound = queued !== undefined;
    checkLimits(unit, path, bound, messages);
    checkMethods(unit.methods, `${path}.methods`, bound, messages);
  }
};

const servicesMessages = (services, lifecycle) => {
  const messages = [];
  const bound = services.queue !== undefined;
  checkLimits(services, 'services', bound, messages);
  checkDuration(services.grace, 'grace', messages);
  const stop = lifecycle?.stop;
  const isShort = typeof stop === 'number' && services.grace >= stop;
  if (isShort) messages.push('grace must be less than lifecycle.stop');
  checkUnits(services.units, services, messages);
  return messages;
};

const PROTECT_ENTRY = /^[^/.*]+(\/[^/]+)?$/;
const MAX_AUDIENCE_LENGTH = 1024;

const checkProtectEntries = (protect, messages) => {
  if (!Array.isArray(protect)) {
    messages.push('protect must be an array of unit and unit/method names');
    return;
  }
  for (let i = 0; i < protect.length; i++) {
    const entry = protect[i];
    const isEntry = typeof entry === 'string' && PROTECT_ENTRY.test(entry);
    if (isEntry) continue;
    const shown = JSON.stringify(entry);
    messages.push(`protect entry ${shown} must be unit or unit/method`);
  }
};

const checkAudiences = (names, messages) => {
  if (!Array.isArray(names)) {
    messages.push('names must be an array of audience strings');
    return;
  }
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const isName = typeof name === 'string' && name !== '';
    if (isName && name.length <= MAX_AUDIENCE_LENGTH) continue;
    messages.push(`names entry ${JSON.stringify(name)} must be an audience`);
  }
};

// Absent and null differ: an absent field takes its default, null is an error
const protectionShape = (protection) => {
  if (!isHashObject(protection)) return ['protection.js must define an object'];
  const messages = [];
  const keys = Object.keys(protection);
  for (let i = 0; i < keys.length; i++) {
    if (protection[keys[i]] !== null) continue;
    messages.push(`protection.${keys[i]} must not be null`);
  }
  return messages;
};

const protectionMessages = (protection) => {
  const messages = [];
  const { protect, names, timeout } = protection;
  if (protect !== undefined) checkProtectEntries(protect, messages);
  if (names !== undefined) checkAudiences(names, messages);
  const isTimeout = isDuration(timeout) && timeout !== 0;
  if (timeout !== undefined && !isTimeout) {
    messages.push(`timeout must be an integer from 1 to ${TIMER_MAX}`);
  }
  return messages.map((message) => `protection.${message}`);
};

const SHAPES = { services: shapeMessages, protection: protectionShape };

const CHECKS = {
  services: (services, config) => servicesMessages(services, config.lifecycle),
  protection: protectionMessages,
};

const loadConfigSchemas = (root) => {
  const schemaPath = path.join(root, 'schemas/config');
  const load = (section) => loadSchema(path.join(schemaPath, `${section}.js`));
  return Promise.all(CONFIG_SECTIONS.map(load));
};

const collectConfigErrors = async (config, root, discovered = null) => {
  if (!configSchemas) configSchemas = loadConfigSchemas(root);
  const schemas = await configSchemas;
  const foundProviders = discovered ?? loadProviders(process.cwd());
  const owners = foundProviders.owners;
  const messages = [];
  for (let i = 0; i < CONFIG_SECTIONS.length; i++) {
    const section = CONFIG_SECTIONS[i];
    const loc = `application/config/${section}.js`;
    const data = config[section];
    if (section === 'server') {
      const conflicts = providerMessages(owners);
      for (let j = 0; j < conflicts.length; j++) messages.push(conflicts[j]);
      const found = serverConfigErrors(data, loc, owners);
      for (let j = 0; j < found.length; j++) messages.push(found[j]);
      continue;
    }
    const required = Object.hasOwn(REQUIRED_SECTION, section);
    const optional = Object.hasOwn(OPTIONAL_SECTION, section);
    if (optional && data === undefined) continue;
    if (required && isAbsent(data)) {
      messages.push(`${section}.js is required in ${loc}`);
      continue;
    }
    const shaper = SHAPES[section];
    const shape = shaper ? shaper(data) : [];
    for (let j = 0; j < shape.length; j++) {
      messages.push(`${shape[j]} in ${loc}`);
    }
    if (shape.length > 0) continue;
    const checkResult = schemas[i].check(data);
    const checker = CHECKS[section];
    if (checkResult.valid && checker) {
      const found = checker(data, config);
      for (let j = 0; j < found.length; j++) {
        messages.push(`${found[j]} in ${loc}`);
      }
    }
    if (checkResult.valid) continue;
    const errors = checkResult.errors;
    for (let j = 0; j < errors.length; j++) {
      messages.push(`${errors[j]} in ${loc}`);
    }
  }
  return messages;
};

module.exports = {
  CONFIG_SECTIONS,
  loadProviders,
  planThreads,
  collectConfigErrors,
};

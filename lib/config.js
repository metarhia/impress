'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { isHashObject } = require('metautil');
const schemas = require('../schemas/config/index.js');
const { MAX_TIMER_MS, LINK_MARGIN_MS } = require('../schemas/fields.js');

const OPTIONAL = new Set(['services', 'protection', 'server', 'cache']);

const HTTP = new Set(['http/1.1', 'h2']);
const TRANSPORTS = new Map([
  ['http/1.1', ['tcp']],
  ['h2', ['tcp']],
  ['stun.turn', ['udp', 'tcp']],
  ['stun.nat-discovery', ['udp', 'tcp']],
]);

const defaultTransports = (protocols) => {
  const names = protocols.flatMap((id) => TRANSPORTS.get(id) ?? []);
  return [...new Set(names)];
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

const loadProviders = (root) => {
  const providers = [];
  const owners = new Map();
  const app = readJson(path.join(root, 'package.json'));
  const dependencies = app?.dependencies;
  if (!isHashObject(dependencies)) return { providers, owners };
  for (const name of Object.keys(dependencies)) {
    const file = path.join(root, 'node_modules', name, 'package.json');
    const listed = readJson(file)?.metarhia?.protocols;
    if (!Array.isArray(listed)) continue;
    const valid = listed.filter((id) => typeof id === 'string' && id);
    const protocols = [...new Set(valid)];
    if (!protocols.length) continue;
    providers.push({ name, protocols });
    for (const id of protocols) {
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id).push(name);
    }
  }
  return { providers, owners };
};

// The application gets its own copy, Impress works with that beside it
const SHARED = ['metautil', 'metacom'];

const ownPath = (name) => {
  const found = require.resolve.paths(name).map((dir) => path.join(dir, name));
  return found.find((dir) => fs.existsSync(dir));
};

const describeCopy = (dir) => {
  const version = readJson(path.join(dir, 'package.json'))?.version;
  return `${version ?? 'unknown'} in ${dir}`;
};

// A warning for each package that the application has beside that of Impress
const copyWarnings = (root) => {
  const messages = [];
  for (const name of SHARED) {
    const ofApp = path.join(root, 'node_modules', name);
    const ofImpress = ownPath(name);
    if (!fs.existsSync(ofApp)) continue;
    if (fs.realpathSync(ofApp) === fs.realpathSync(ofImpress)) continue;
    const copies = [describeCopy(ofApp), describeCopy(ofImpress)];
    const found = `The application and Impress have two copies of ${name}`;
    const fix = `the dependency and "overrides": { "${name}": "$${name}" }`;
    const advice = `One needs ${fix} in package.json of the application`;
    messages.push(`${found}: ${copies.join(' and ')}. ${advice}`);
  }
  return messages;
};

const quoteList = (names) => names.map((name) => `"${name}"`).join(' and ');

const providerMessages = (owners) => {
  const messages = [];
  for (const [id, names] of owners) {
    if (names.length < 2) continue;
    const who = quoteList(names);
    const text = `Protocol "${id}" is provided by ${who} in package.json`;
    messages.push(text);
  }
  return messages;
};

const assignProviders = (threads, providers) => {
  for (const { name, protocols } of providers) {
    const ids = protocols.filter((id) => !HTTP.has(id));
    const matched = [];
    for (const thread of threads) {
      // Balance and redirect groups start no provider
      if (thread.balance || thread.redirect) continue;
      const common = ids.filter((id) => thread.protocols.includes(id));
      if (common.length) matched.push({ thread, protocols: common });
    }
    const count = matched.length;
    for (const [index, item] of matched.entries()) {
      const record = { name, protocols: item.protocols, index, count };
      item.thread.providers.push(record);
    }
  }
};

const resolveApplication = ({ application, protocols, balance, redirect }) => {
  if (balance || redirect) return false;
  return application ?? protocols.some((id) => HTTP.has(id));
};

// Schema validation has already checked each group. These rules depend on
// other groups, installed providers or the transports inferred from protocols.
const serverConfigErrors = (groups, owners) => {
  const messages = [];
  const ports = new Set();
  const storage = [];
  for (const [name, group] of Object.entries(groups)) {
    const where = `in group "${name}"`;
    const { protocols, balance, redirect, owner } = group;
    const transports = group.transports ?? defaultTransports(protocols);
    for (const id of protocols) {
      if (HTTP.has(id) || owners.has(id)) continue;
      const reason = TRANSPORTS.has(id)
        ? 'No provider for protocol'
        : 'Unknown protocol';
      messages.push(`${reason} "${id}" ${where}`);
    }
    for (const port of group.ports.flat()) {
      if (ports.has(port)) messages.push(`Port ${port} is repeated ${where}`);
      ports.add(port);
    }
    if (!transports.includes('tcp')) {
      if (group.tls) messages.push(`tls requires tcp ${where}`);
      if (group.domains) messages.push(`domains requires tcp ${where}`);
    }
    if (group.domains && !protocols.some((id) => TRANSPORTS.has(id))) {
      messages.push(`domains requires a named protocol ${where}`);
    }
    if (balance && redirect) {
      messages.push(`balance and redirect cannot be combined ${where}`);
    }
    // Such a group answers with a redirect and starts no provider
    const isFront = Boolean(balance || redirect);
    if (isFront && !protocols.every((id) => HTTP.has(id))) {
      messages.push(`balance and redirect take only http/1.1 and h2 ${where}`);
    }
    if (balance && !Object.hasOwn(groups, balance)) {
      messages.push(`Unknown balance target "${balance}" ${where}`);
    }
    if (!owner) continue;
    storage.push(name);
    if (balance || redirect) {
      messages.push(
        `owner cannot be combined with balance or redirect ${where}`,
      );
    } else if (!resolveApplication(group)) {
      messages.push(`owner requires an application group ${where}`);
    }
    if (group.ports.length !== 1) {
      messages.push(
        `owner needs exactly one ports entry, which is one thread ${where}`,
      );
    }
  }
  if (storage.length > 1) {
    messages.push(
      `Only one group can be the owner, found ${quoteList(storage)}`,
    );
  }
  return messages;
};

// A redirect leads to the first group with tls, without one to 443
const securePort = (server) => {
  for (const group of Object.values(server)) {
    if (group.tls && !group.redirect) return group.ports.flat()[0];
  }
  return 443;
};

// Absent ones stay undefined, Metacom has the defaults
const clientLimits = (settings) => ({
  maxBodySize: settings.maxBodySize,
  maxInitialBodySize: settings.maxInitialBodySize,
  maxMessageSize: settings.maxMessageSize,
  maxTextSize: settings.maxTextSize,
  maxInitialTextSize: settings.maxInitialTextSize,
  maxInitialBinarySize: settings.maxInitialBinarySize,
  maxInitialUnclaimedBytes: settings.maxInitialUnclaimedBytes,
  messageTimeout: settings.messageTimeout,
  maxCalls: settings.maxCalls,
  maxMalformedPackets: settings.maxMalformedPackets,
});

const planThreads = (server, network, providers = []) => {
  const threads = [];
  let testsAssigned = false;
  for (const [group, settings] of Object.entries(server ?? {})) {
    const { protocols, balance, redirect, ports } = settings;
    const application = resolveApplication(settings);
    const thread = {
      group,
      protocols,
      host: settings.host ?? '0.0.0.0',
      tls: settings.tls ?? false,
      domains: settings.domains ?? [],
      cors: settings.cors ?? null,
      // Without a list Metacom goes by cors
      origins: settings.origins,
      trustedProxies: settings.trustedProxies ?? [],
      limits: clientLimits(settings),
      maxPipelined: settings.maxPipelined,
      maxConcurrentStreams: settings.maxConcurrentStreams,
      maxConnections: settings.maxConnections,
      balance: balance ?? null,
      redirect: redirect ?? null,
      owner: settings.owner ?? false,
      nagle: settings.nagle ?? network.nagle,
      timeouts: { ...network.timeouts, ...settings.timeouts },
      queue: settings.queue ?? network.queue,
      transports: settings.transports ?? defaultTransports(protocols),
      application,
      target: null,
    };
    if (balance) {
      const target = server[balance];
      const protocol = target.tls ? 'https' : 'http';
      thread.target = { protocol, ports: target.ports.flat() };
    }
    if (redirect) {
      thread.target = { protocol: 'https', ports: [securePort(server)] };
    }
    for (const entry of ports) {
      const bound = Array.isArray(entry) ? entry.slice() : [entry];
      const runTests = application && !testsAssigned;
      if (runTests) testsAssigned = true;
      threads.push({ ...thread, ports: bound, runTests, providers: [] });
    }
  }
  assignProviders(threads, providers);
  return threads;
};

const serviceErrors = (services, lifecycle) => {
  const messages = [];
  if (services.grace >= lifecycle?.stop) {
    messages.push('services.grace must be less than lifecycle.stop');
  }
  const check = (scope, path, inherited) => {
    const queue = scope.queue ?? inherited;
    if (scope.timeout === 0 && !queue) {
      messages.push(`${path}.timeout 0 needs a queue to bound concurrency`);
    }
    return queue;
  };
  check(services, 'services');
  for (const [unit, settings] of Object.entries(services.units ?? {})) {
    const path = `services.units.${unit}`;
    const queue = check(settings, path, services.queue);
    for (const [method, limits] of Object.entries(settings.methods ?? {})) {
      check(limits, `${path}.methods.${method}`, queue);
    }
  }
  return messages;
};

// application.invoke waits for a worker, the job and the link in one timer
const workersErrors = ({ wait, timeout }) => {
  const total = wait + timeout + LINK_MARGIN_MS;
  if (timeout === 0 || total <= MAX_TIMER_MS) return [];
  const limit = MAX_TIMER_MS - LINK_MARGIN_MS;
  return [`workers.wait and workers.timeout must be at most ${limit} together`];
};

// Rules that a schema can not express, for valid sections only
const SECTION_RULES = {
  server: (data, config, owners) => serverConfigErrors(data, owners),
  services: (data, config) => serviceErrors(data, config.lifecycle),
  workers: (data) => workersErrors(data),
};

const collectConfigErrors = (
  config,
  discovered = loadProviders(process.cwd()),
) => {
  const { owners } = discovered;
  const messages = providerMessages(owners);
  for (const [section, schema] of Object.entries(schemas)) {
    const loc = `application/config/${section}.js`;
    const data = config[section];
    if (data === undefined && OPTIONAL.has(section)) continue;
    if (data === undefined || data === null) {
      messages.push(`${section}.js is required in ${loc}`);
      continue;
    }
    const { valid, errors } = schema.check(data, section);
    const rule = SECTION_RULES[section];
    if (valid && rule) errors.push(...rule(data, config, owners));
    for (const error of errors) messages.push(`${error} in ${loc}`);
  }
  return messages;
};

module.exports = {
  loadProviders,
  copyWarnings,
  planThreads,
  collectConfigErrors,
};

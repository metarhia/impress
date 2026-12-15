'use strict';

const { isHashObject } = require('metautil');

const { keys, check } = require('../schemas/contracts/service.js');

const SELECTIONS = new WeakMap();
const NO_SELECTION = Object.freeze({ units: new Set(), methods: new Set() });

// Protection names are 'unit', 'unit/method' or, as Metacom asks, a unit
// with a version such as 'unit.2/method'; a version never narrows a name
const splitName = (name) => {
  const slash = name.indexOf('/');
  const target = slash === -1 ? name : name.slice(0, slash);
  const dot = target.indexOf('.');
  const unit = dot === -1 ? target : target.slice(0, dot);
  const method = slash === -1 ? '' : name.slice(slash + 1);
  return { unit, method };
};

// The configured list as sets, built once per list
const selectionOf = (list) => {
  if (!Array.isArray(list) || list.length === 0) return NO_SELECTION;
  const known = SELECTIONS.get(list);
  if (known) return known;
  const units = new Set();
  const methods = new Set();
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (entry.includes('/')) methods.add(entry);
    else units.add(entry);
  }
  const selection = { units, methods };
  SELECTIONS.set(list, selection);
  return selection;
};

// Whether the config/protection.js list names a unit or a unit/method
const isListed = (config, unit, method) => {
  const selection = selectionOf(config?.protection?.protect);
  if (selection.units.has(unit)) return true;
  return method !== '' && selection.methods.has(`${unit}/${method}`);
};

// Arguments of application.setProtection: the keys and callbacks of the
// server. Metacom checks them again when it creates the Server
const readProtection = (options) => {
  if (!isHashObject(options)) {
    throw new TypeError('Expected protection options');
  }
  const { identity, trusted, verify, ...extra } = options;
  const peers = Array.isArray(trusted) ? [...trusted] : trusted;
  check(keys, { identity, trusted: peers, verify, ...extra }, 'protection');
  const own = isHashObject(identity)
    ? Object.freeze({ ...identity })
    : identity;
  return Object.freeze({
    identity: own ?? null,
    trusted: peers ?? [],
    verify: verify ?? null,
  });
};

// Policy of the Server: config/protection.js, what setProtection gave and
// the selection. An identity makes the server answer hellos
const createServerPolicy = (section, given, protect) => {
  const policy = { ...section, protect };
  if (!given) return policy;
  if (given.identity) policy.identity = given.identity;
  policy.trusted = given.trusted;
  if (given.verify) policy.verify = given.verify;
  return policy;
};

module.exports = {
  splitName,
  isListed,
  readProtection,
  createServerPolicy,
};

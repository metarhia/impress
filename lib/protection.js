'use strict';

const { isHashObject } = require('metautil');

const { keys, check } = require('../schemas/contracts/service.js');

const SELECTIONS = new WeakMap();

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

// The configured list as a set, built once per list
const selectionOf = (list) => {
  const known = SELECTIONS.get(list);
  if (known) return known;
  const selection = new Set(list);
  SELECTIONS.set(list, selection);
  return selection;
};

// Whether the config/protection.js list names a unit or a unit/method
const isListed = (config, unit, method) => {
  const list = config.protection?.protect;
  if (!list) return false;
  const selection = selectionOf(list);
  return selection.has(unit) || selection.has(`${unit}/${method}`);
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

module.exports = { splitName, isListed, readProtection };

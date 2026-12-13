'use strict';

const { isHashObject } = require('metautil');

const SET_FIELDS = ['identity', 'trusted', 'verify'];
const CONFIG_FIELDS = ['session', 'requireKey', 'names', 'timeout'];
// Metacom signs only 'metacom/1 initiator' or 'metacom/1 responder' and a
// 32-byte hash, so no handshake input can start like this label
const PROBE = new TextEncoder().encode('impress/1 identity probe');
const MISMATCH = 'Identity privateKey does not match publicKey';
const EXTRACTABLE = 'Identity publicKey must be extractable';
const CHECKED = new WeakMap();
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
    throw new TypeError('Protection must be an object');
  }
  const keys = Object.keys(options);
  for (let i = 0; i < keys.length; i++) {
    if (SET_FIELDS.includes(keys[i])) continue;
    throw new TypeError(`Unknown protection option: ${keys[i]}`);
  }
  const { identity = null, trusted = [], verify = null } = options;
  const isIdentity = isHashObject(identity) || typeof identity === 'function';
  if (identity !== null && !isIdentity) {
    throw new TypeError('Protection identity must be an object or a function');
  }
  if (!Array.isArray(trusted)) {
    throw new TypeError('Protection trusted must be an array');
  }
  if (verify !== null && typeof verify !== 'function') {
    throw new TypeError('Protection verify must be a function');
  }
  const own = isHashObject(identity)
    ? Object.freeze({ ...identity })
    : identity;
  return Object.freeze({ identity: own, trusted: trusted.slice(), verify });
};

const signParams = (key) => {
  const algorithm = key?.algorithm;
  if (algorithm?.name === 'Ed25519') return { name: 'Ed25519' };
  if (algorithm?.name === 'ECDSA') return { name: 'ECDSA', hash: 'SHA-256' };
  return null;
};

// Metacom checks a key pair only in listen(), which a Server behind a
// Listener never calls, and never for an identity function. The private
// key signs a label of its own and the public key verifies it. Every
// handshake sends the public key, so it must also export. An identity
// with a sign hook is not probed: a hook may refuse any other input, and
// Metacom checks its signatures at every handshake
const probeKeyPair = async (identity) => {
  const { subtle } = globalThis.crypto;
  const { publicKey, privateKey } = identity;
  const params = signParams(privateKey);
  const verify = async () => {
    const signature = await subtle.sign(params, privateKey, PROBE);
    return subtle.verify(params, publicKey, signature, PROBE);
  };
  const isPair = await verify().catch(() => false);
  if (!isPair) throw new TypeError(MISMATCH);
  const exported = await subtle.exportKey('spki', publicKey).catch(() => null);
  if (!exported) throw new TypeError(EXTRACTABLE);
};

// Rejects when an identity holding a privateKey does not pair with its
// publicKey; each identity is probed once
const checkIdentity = (identity) => {
  const isProbed = isHashObject(identity) && identity.privateKey !== undefined;
  if (!isProbed || identity.sign !== undefined) return Promise.resolve();
  const known = CHECKED.get(identity);
  if (known) return known;
  const checking = probeKeyPair(identity);
  CHECKED.set(identity, checking);
  return checking;
};

// What Metacom gets as identity: an identity object as it is, an identity
// function wrapped so that every identity it returns is checked first
const identitySource = (given) => {
  if (typeof given !== 'function') return given;
  return async () => {
    const identity = await given();
    await checkIdentity(identity);
    return identity;
  };
};

// Checks the identity the application gave, asking a function once
const checkGivenIdentity = async (given) => {
  const identity = typeof given === 'function' ? await given() : given;
  await checkIdentity(identity);
};

// Policy of the Server: config/protection.js, what setProtection gave and
// the selection. An identity makes the server answer hellos
const createServerPolicy = (section, given, protect) => {
  const policy = { protect };
  const source = section ?? {};
  for (let i = 0; i < CONFIG_FIELDS.length; i++) {
    const field = CONFIG_FIELDS[i];
    if (source[field] !== undefined) policy[field] = source[field];
  }
  if (!given) return policy;
  if (given.identity) policy.identity = identitySource(given.identity);
  policy.trusted = given.trusted;
  if (given.verify) policy.verify = given.verify;
  return policy;
};

module.exports = {
  splitName,
  isListed,
  readProtection,
  checkGivenIdentity,
  createServerPolicy,
};

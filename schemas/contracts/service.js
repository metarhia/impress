'use strict';

const { Schema } = require('metaschema');
const { isHashObject } = require('metautil');
const { flag, name, duration, queue } = require('../fields.js');

const trustedKey = {
  type: 'scalar',
  validate: (value) =>
    typeof value === 'string' ||
    value?.type === 'public' ||
    'expected a fingerprint or public key',
};
const keySource = {
  type: 'scalar',
  nullable: false,
  validate: (value) =>
    typeof value === 'function' ||
    isHashObject(value) ||
    'must be an identity or a function',
};

const registration = Schema.from({
  unit: { type: 'string', validate: name },
  methods: { type: 'object', key: name, value: 'callable', length: [1] },
  options: {
    'access?': { enum: ['public', 'session'], nullable: false },
    'protect?': flag,
  },
});

// Optional limits in the exports of an API file
const limits = Schema.from({ 'timeout?': duration, 'queue?': queue });

const keys = Schema.from({
  'identity?': keySource,
  'trusted?': { array: trustedKey, nullable: false },
  'verify?': { type: 'callable', nullable: false },
});

const check = (contract, value, path) => {
  const { valid, errors } = contract.check(value, path);
  if (!valid) throw new TypeError(errors.join('; '));
};

module.exports = { registration, limits, keys, check };

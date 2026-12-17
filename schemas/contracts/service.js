'use strict';

const { Schema } = require('metaschema');
const { name, duration, queue } = require('../fields.js');

const registration = Schema.from({
  unit: { type: 'string', validate: name },
  methods: { type: 'object', key: name, value: 'callable', length: [1] },
  options: {
    'access?': { enum: ['public', 'session'], nullable: false },
  },
});

// Optional limits in the exports of an API file
const limits = Schema.from({ 'timeout?': duration, 'queue?': queue });

const check = (contract, value, path) => {
  const { valid, errors } = contract.check(value, path);
  if (!valid) throw new TypeError(errors.join('; '));
};

module.exports = { registration, limits, check };

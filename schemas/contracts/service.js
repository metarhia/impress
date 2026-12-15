'use strict';

const { schema, record, dictionary, name } = require('../fields.js');

const registration = schema({
  unit: { type: 'string', validate: name },
  methods: dictionary('callable'),
  options: record({
    'access?': { enum: ['public', 'session'] },
    protect: '?boolean',
  }),
});

const keys = schema(
  record({
    identity: '?keySource',
    trusted: { array: 'trustedKey', required: false },
    verify: '?callable',
  }),
);

const check = (contract, value, path) => {
  const { valid, errors } = contract.check(value, path);
  if (!valid) throw new TypeError(errors.join('; '));
};

module.exports = { registration, keys, check };

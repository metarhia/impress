'use strict';

const { isHashObject } = require('metautil');
const { record, queue, timeouts } = require('../fields.js');

const group = record({
  host: '?string',
  ports: { array: 'portEntry', length: [1] },
  protocols: { array: { type: 'string', length: [1] }, length: [1] },
  'transports?': { array: { enum: ['tcp', 'udp'] }, length: [1] },
  tls: '?boolean',
  'domains?': { array: 'string' },
  application: '?boolean',
  owner: '?boolean',
  'balance?': { type: 'string', length: [1] },
  'redirect?': { enum: ['https'] },
  nagle: '?boolean',
  'timeouts?': timeouts,
  'queue?': queue,
  'cors?': record({ origin: '?string' }),
});

module.exports = {
  object: { string: group },
  required: false,
  validate: (value) => isHashObject(value) || 'must define server groups',
};

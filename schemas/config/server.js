'use strict';

const { Schema } = require('metaschema');
const { flag, positive, queue, timeouts } = require('../fields.js');

const port = { type: 'integer', min: 0, max: 65535 };
const single = Schema.from(port);
const list = Schema.from({ array: port, length: [1] });
const portEntry = {
  type: 'scalar',
  validate: (value, path) =>
    (Array.isArray(value) ? list : single).check(value, path),
};

const group = {
  'host?': { type: 'string', nullable: false },
  ports: { array: portEntry, length: [1] },
  protocols: { array: { type: 'string', length: [1] }, length: [1] },
  'transports?': {
    array: { enum: ['tcp', 'udp'] },
    length: [1],
    nullable: false,
  },
  'tls?': flag,
  'domains?': { array: 'string', nullable: false },
  'application?': flag,
  'owner?': flag,
  'balance?': { type: 'string', length: [1], nullable: false },
  'redirect?': { enum: ['https'], nullable: false },
  'nagle?': flag,
  'timeouts?': timeouts,
  'queue?': queue,
  'cors?': {
    schema: { 'origin?': { type: 'string', nullable: false } },
    nullable: false,
  },
  // The next request can come just before the end of the last reply
  'maxPipelined?': { ...positive, min: 2 },
};

module.exports = { type: 'object', key: 'string', value: group };

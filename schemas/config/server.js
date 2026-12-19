'use strict';

const net = require('node:net');

const { Schema } = require('metaschema');
const { flag, queue, timeouts } = require('../fields.js');

const BITS = new Map([
  [4, 32],
  [6, 128],
]);
const PREFIX = /^\d{1,3}$/;

// The rules of Metacom: an address or a subnet in CIDR notation,
// no port and no zone
const isSubnet = (value) => {
  const parts = value.split('/');
  const address = parts[0];
  const bits = BITS.get(net.isIP(address));
  const isAddress = bits !== undefined && !address.includes('%');
  if (!isAddress || parts.length > 2) return false;
  if (parts.length === 1) return true;
  const digits = parts[1];
  return PREFIX.test(digits) && Number(digits) <= bits;
};

const proxy = {
  type: 'string',
  validate: (value) => isSubnet(value) || 'expected an address or a subnet',
};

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
  'trustedProxies?': { array: proxy, nullable: false },
};

module.exports = { type: 'object', key: 'string', value: group };

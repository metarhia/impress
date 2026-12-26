'use strict';

const net = require('node:net');

const { Schema } = require('metaschema');
const { flag, positive, queue, timeouts } = require('../fields.js');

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

// A header holds visible ASCII characters only, and so does what a browser
// sends: it writes other letters of a host in Punycode
const VISIBLE = /^[\x21-\x7e]+$/;
const ORIGIN = /^[a-z][a-z\d+.-]*:\/\/[^,/?#@*]+$/i;
const WEB = /^https?:/i;
// No page with a host has such an origin. Installed applications and
// extensions have schemes of their own
const NOT_PAGES = /^(wss?|ftp|file|blob|data|about):/i;

// What a browser sends in Origin: scheme, host and port without a path. For
// a site it leaves out the default port. Another entry would never match
const isOrigin = (value) => {
  if (!VISIBLE.test(value) || !ORIGIN.test(value)) return false;
  if (NOT_PAGES.test(value)) return false;
  if (!WEB.test(value)) return true;
  return URL.canParse(value) && new URL(value).origin === value.toLowerCase();
};

const origin = {
  type: 'string',
  validate: (value) =>
    value === '*' || isOrigin(value) || 'expected an origin or "*"',
};

// This one goes to the browser as it is, and is compared letter by letter
const isExact = (value) => {
  const exact = WEB.test(value) ? new URL(value).origin : value.toLowerCase();
  return exact === value;
};

const corsOrigin = {
  type: 'string',
  nullable: false,
  validate: (value) => {
    if (value === '*' || (isOrigin(value) && isExact(value))) return true;
    return 'expected an origin in lower case or "*"';
  },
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
    schema: { 'origin?': corsOrigin },
    nullable: false,
  },
  'origins?': { array: origin, nullable: false },
  'trustedProxies?': { array: proxy, nullable: false },
  'maxBodySize?': positive,
  'maxInitialBodySize?': positive,
  'maxMessageSize?': positive,
  'maxTextSize?': positive,
  'maxInitialTextSize?': positive,
  'maxInitialBinarySize?': positive,
  'maxInitialUnclaimedBytes?': positive,
  'messageTimeout?': positive,
  'maxCalls?': positive,
  'maxMalformedPackets?': positive,
  // The next request can come just before the end of the last reply
  'maxPipelined?': { ...positive, min: 2 },
  'maxConcurrentStreams?': positive,
  'maxConnections?': positive,
};

module.exports = { type: 'object', key: 'string', value: group };

'use strict';

const net = require('node:net');

// The last key of each client, its address can change only with a proxy
const NETWORKS = new WeakMap();

// SocketAddress normalizes the spelling, including mapped IPv4 addresses
const networkOf = (source) => {
  if (!net.isIPv6(source)) return source;
  const { address } = new net.SocketAddress({
    family: 'ipv6',
    address: source,
  });
  if (address.startsWith('::ffff:') && address.includes('.')) {
    return address.slice(7);
  }
  const [head, tail] = address.split('::');
  const groups = head ? head.split(':') : [];
  if (groups.length < 4) {
    const end = tail ? tail.split(':') : [];
    while (groups.length + end.length < 8) groups.push('0');
    groups.push(...end);
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
};

// Names a visitor without an account: an IPv4 address or an IPv6 /64
const visitorKey = (client) => {
  const source = client.source ?? '';
  if (!source.includes(':')) return source;
  const saved = NETWORKS.get(client);
  if (saved?.source === source) return saved.key;
  const key = networkOf(source);
  NETWORKS.set(client, { source, key });
  return key;
};

module.exports = { visitorKey };

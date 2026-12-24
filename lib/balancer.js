'use strict';

const http = require('node:http');
const net = require('node:net');

const { sample } = require('metautil');
const { buildHeaders, matchDomain } = require('metacom');

const SAFE_METHODS = ['GET', 'HEAD'];
const HTTPS_PORT = 443;
const MAX_HOST_LENGTH = 253;
const LABEL = '[a-z\\d_]([a-z\\d_-]{0,61}[a-z\\d_])?';
const HOST_NAME = new RegExp(`^${LABEL}(\\.${LABEL})*\\.?$`, 'i');

// HTTP/2 names the host in :authority, HTTP/1.1 in Host
const authorityOf = ({ headers }) => {
  const value = headers[':authority'] ?? headers.host;
  return typeof value === 'string' ? value : '';
};

// The host without the port, an IPv6 address keeps its brackets
const hostOf = (authority) => {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end === -1 ? '' : authority.slice(0, end + 1);
  }
  const colon = authority.indexOf(':');
  return colon === -1 ? authority : authority.slice(0, colon);
};

// The name or the address without brackets, empty for anything else. The
// host goes into Location, so it can not hold a path or a user name
const nameOf = (host) => {
  if (host.startsWith('[')) {
    const address = host.slice(1, -1);
    const isAddress = net.isIPv6(address) && !address.includes('%');
    return isAddress ? address : '';
  }
  const isName = host.length <= MAX_HOST_LENGTH && HOST_NAME.test(host);
  return isName ? host : '';
};

// Requests of a balance or redirect group. The Listener of Metacom opens
// its ports, applies tls and domains and passes the connections here
class Balancer {
  #headers = null;
  #options = null;
  httpServer = null;

  constructor(options) {
    this.#options = options;
    this.#headers = buildHeaders(options.cors);
    this.httpServer = http.createServer((req, res) => {
      this.#handleRequest(req, res);
    });
  }

  // A request without a valid host can not be redirected and is answered 400.
  // The Listener compares the domains with the first request of a connection
  #handleRequest(req, res) {
    const isRedirect = this.#options.redirect === 'https';
    if (!isRedirect && req.method === 'OPTIONS') {
      res.writeHead(200, this.#headers);
      res.end();
      return;
    }
    req.resume();
    const host = hostOf(authorityOf(req));
    const name = nameOf(host);
    const { protocol, ports, domains } = this.#options;
    if (!name || !matchDomain(domains, name)) {
      res.writeHead(name ? 421 : 400);
      res.end();
      return;
    }
    const route = req.url?.startsWith('/') ? req.url : '/';
    if (isRedirect) {
      const [port] = ports;
      const suffix = port === HTTPS_PORT ? '' : `:${port}`;
      res.writeHead(301, { Location: `https://${host}${suffix}${route}` });
      res.end();
      return;
    }
    const targetPort = sample(ports);
    const location = `${protocol}://${host}:${targetPort}${route}`;
    const code = SAFE_METHODS.includes(req.method) ? 302 : 307;
    res.writeHead(code, { ...this.#headers, Location: location });
    res.end();
  }
}

module.exports = { Balancer };

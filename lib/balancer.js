'use strict';

const { once } = require('node:events');
const http = require('node:http');

const { delay, parseHost, sample } = require('metautil');
const { buildHeaders } = require('metacom');

const LISTEN_ATTEMPTS = 3;
const SAFE_METHODS = ['GET', 'HEAD'];

const redirectHttps = (req, res) => {
  const header = req.headers.host;
  const host = typeof header === 'string' ? header : '';
  const route = typeof req.url === 'string' ? req.url : '/';
  const location = `https://${host}${route}`;
  req.resume();
  res.writeHead(301, { Location: location });
  res.end();
};

class Balancer {
  #console = null;
  #headers = null;
  #options = null;
  httpServer = null;

  constructor(context, options) {
    this.#console = context.console;
    this.#options = options;
    this.#headers = buildHeaders(options.cors);
    this.httpServer = http.createServer();
    this.httpServer.on('request', (req, res) => {
      this.#handleRequest(req, res);
    });
  }

  #handleRequest(req, res) {
    if (this.#options.redirect === 'https') {
      return void redirectHttps(req, res);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(200, this.#headers);
      res.end();
      return;
    }
    const host = parseHost(req.headers.host);
    const { protocol, ports } = this.#options;
    const targetPort = sample(ports);
    const location = `${protocol}://${host}:${targetPort}${req.url}`;
    const { method } = req;
    const code = SAFE_METHODS.includes(method) ? 302 : 307;
    res.writeHead(code, { ...this.#headers, Location: location });
    res.end();
  }

  async listen() {
    const { host, port, timeouts } = this.#options;
    const server = this.httpServer;
    let attempts = LISTEN_ATTEMPTS;
    while (!server.listening) {
      const listening = once(server, 'listening');
      server.listen(port, host);
      try {
        await listening;
      } catch (error) {
        attempts--;
        if (error.code !== 'EADDRINUSE' || attempts === 0) throw error;
        this.#console.warn(`Address in use: ${host}:${port}, retry...`);
        await delay(timeouts.bind);
      }
    }
    this.#console.info(`Listen port ${port}`);
    server.on('error', (error) => {
      this.#console.error(error);
    });
    return this;
  }

  async close() {
    if (!this.httpServer.listening) return;
    this.httpServer.removeAllListeners();
    await new Promise((resolve) => {
      this.httpServer.close((error) => {
        if (error) this.#console.error(error);
        resolve();
      });
    });
  }
}

module.exports = { Balancer };

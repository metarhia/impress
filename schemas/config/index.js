'use strict';

const { schema } = require('../fields.js');

module.exports = {
  cache: schema(require('./cache.js')),
  log: schema(require('./log.js')),
  scale: schema(require('./scale.js')),
  server: schema(require('./server.js')),
  network: schema(require('./network.js')),
  lifecycle: schema(require('./lifecycle.js')),
  scheduler: schema(require('./scheduler.js')),
  workers: schema(require('./workers.js')),
  sessions: schema(require('./sessions.js')),
  services: schema(require('./services.js')),
  protection: schema(require('./protection.js')),
};

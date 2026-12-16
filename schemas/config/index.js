'use strict';

const { Schema } = require('metaschema');

module.exports = {
  cache: Schema.from(require('./cache.js')),
  log: Schema.from(require('./log.js')),
  scale: Schema.from(require('./scale.js')),
  server: Schema.from(require('./server.js')),
  network: Schema.from(require('./network.js')),
  lifecycle: Schema.from(require('./lifecycle.js')),
  scheduler: Schema.from(require('./scheduler.js')),
  workers: Schema.from(require('./workers.js')),
  sessions: Schema.from(require('./sessions.js')),
  services: Schema.from(require('./services.js')),
  protection: Schema.from(require('./protection.js')),
};

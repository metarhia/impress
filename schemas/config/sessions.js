'use strict';

const { record } = require('../fields.js');

module.exports = record({
  sid: 'string',
  characters: 'string',
  length: 'number',
  secret: 'string',
  regenerate: 'number',
  expire: 'number',
  persistent: 'boolean',
  limits: {
    ip: 'number',
    user: 'number',
  },
});

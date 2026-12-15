'use strict';

const { record } = require('../fields.js');

module.exports = record({
  keepDays: 'number',
  writeInterval: 'number',
  writeBuffer: 'number',
  toFile: { array: 'string' },
  toStdout: { array: 'string' },
  json: '?boolean',
});

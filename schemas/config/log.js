'use strict';

const { flag } = require('../fields.js');

module.exports = {
  keepDays: 'number',
  writeInterval: 'number',
  writeBuffer: 'number',
  toFile: { array: 'string' },
  toStdout: { array: 'string' },
  'json?': flag,
};

'use strict';

const { flag, positive } = require('../fields.js');

const selection = {
  type: 'string',
  validate: (value) =>
    /^[^/.*]+(\/[^/]+)?$/.test(value) || 'expected unit or unit/method',
};

module.exports = {
  'session?': { enum: ['off', 'auto', 'required'], nullable: false },
  'requireKey?': flag,
  'names?': { array: { type: 'string', length: [1, 1024] }, nullable: false },
  'protect?': { array: selection, nullable: false },
  'timeout?': positive,
};

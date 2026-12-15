'use strict';

const { record, positive } = require('../fields.js');

const selection = {
  type: 'string',
  validate: (value) =>
    /^[^/.*]+(\/[^/]+)?$/.test(value) || 'expected unit or unit/method',
};

module.exports = record({
  'session?': { enum: ['off', 'auto', 'required'] },
  requireKey: '?boolean',
  'names?': { array: { type: 'string', length: [1, 1024] } },
  'protect?': { array: selection },
  'timeout?': positive,
});

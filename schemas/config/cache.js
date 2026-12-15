'use strict';

const { record } = require('../fields.js');

const size = {
  type: 'string',
  validate: (value) => /^\d+\s*([kmgt]?b)?$/i.test(value),
};

module.exports = record({
  'maxFileSize?': size,
  'size?': size,
  'avoid?': { array: 'string' },
});

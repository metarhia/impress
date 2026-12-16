'use strict';

const size = {
  type: 'string',
  nullable: false,
  validate: (value) => /^\d+\s*([kmgt]?b)?$/i.test(value),
};

module.exports = {
  'maxFileSize?': size,
  'size?': size,
  'avoid?': { array: 'string', nullable: false },
};

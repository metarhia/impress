'use strict';

const { natural } = require('../fields.js');

// The last four characters of a token are a checksum, the others are random.
// The shortest token still has 128 random bits
const MIN_LENGTH = 36;
const MIN_CHARACTERS = 16;

const characters = {
  type: 'string',
  nullable: false,
  validate: (value) =>
    new Set(value).size >= MIN_CHARACTERS ||
    `expected at least ${MIN_CHARACTERS} different characters`,
};

module.exports = {
  characters,
  length: { type: 'integer', min: MIN_LENGTH, nullable: false },
  secret: { type: 'string', length: [1], nullable: false },
  // Compared with the clock, so it can be longer than a timer
  expire: natural,
};

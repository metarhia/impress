'use strict';

const { natural } = require('../fields.js');

module.exports = {
  characters: 'string',
  length: 'number',
  secret: 'string',
  // Compared with the clock, so it can be longer than a timer
  expire: natural,
};

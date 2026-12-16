'use strict';

const { duration, positive } = require('../fields.js');

module.exports = {
  start: positive,
  stop: positive,
  watch: duration,
  test: positive,
};

'use strict';

const { record, duration, positive } = require('../fields.js');

module.exports = record({
  start: positive,
  stop: positive,
  watch: duration,
  test: positive,
});

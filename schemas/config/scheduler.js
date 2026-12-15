'use strict';

const { record, duration, positive } = require('../fields.js');

module.exports = record({
  'concurrency?': positive,
  'size?': duration,
  'timeout?': duration,
});

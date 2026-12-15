'use strict';

const { duration, positive } = require('../fields.js');

module.exports = {
  'concurrency?': positive,
  'size?': duration,
  'timeout?': duration,
};

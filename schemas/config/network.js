'use strict';

const { record, queue, timeouts } = require('../fields.js');

module.exports = record({ nagle: 'boolean', queue, timeouts });

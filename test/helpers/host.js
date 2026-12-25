'use strict';

const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const quiet = { debug() {}, log() {}, info() {}, warn() {}, error() {} };

// A console that keeps what is logged as an error
const collectErrors = () => {
  const errors = [];
  const error = (message) => void errors.push(message);
  return { errors, console: { ...quiet, error } };
};

// What lib/place.js and its subclasses need from the application
const createHost = (fields = {}) => ({
  path: ROOT,
  watcher: { watch() {} },
  absolute(relative) {
    return path.join(this.path, relative);
  },
  ...fields,
});

module.exports = { quiet, collectErrors, createHost };

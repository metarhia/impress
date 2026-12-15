'use strict';

const { Model, Schema } = require('metaschema');
const { isHashObject } = require('metautil');

const scalar = (checkType) => ({ kind: 'scalar', construct() {}, checkType });
const port = (value) => Number.isInteger(value) && value >= 0 && value <= 65535;
const callable = (value) => typeof value === 'function';

const types = new Model(
  {
    callable: scalar((value) => callable(value) || 'must be a function'),
    trustedKey: scalar(
      (value) =>
        typeof value === 'string' ||
        value?.type === 'public' ||
        'expected a fingerprint or public key',
    ),
    keySource: scalar(
      (value) =>
        callable(value) ||
        isHashObject(value) ||
        'must be an identity or a function',
    ),
    portEntry: scalar((value) => {
      const ports = Array.isArray(value) ? value : [value];
      return (
        (ports.length > 0 && ports.every(port)) ||
        'must be a port or a non-empty list of ports'
      );
    }),
  },
  new Map(),
);

const schema = (fields) => Schema.from(fields, [types]);

// MetaSchema 2 treats null as absent on optional fields and allows arrays
// in object maps. Keep the stricter application contract in one place.
const record = (fields) => {
  const shape = schema(fields);
  return {
    type: 'json',
    validate(value, path) {
      if (!isHashObject(value)) return 'must be an object';
      for (const key of Object.keys(value)) {
        if (value[key] === null) {
          return `Field "${path}.${key}" must not be null`;
        }
        if (!Object.hasOwn(shape.fields, key)) {
          return `Field "${key}" is not expected in ${path}`;
        }
      }
      return shape.check(value, path);
    },
  };
};

const name = (value) => /^[^./]+$/.test(value);
const dictionary = (entry) => ({
  object: { string: entry },
  validate(value) {
    if (!isHashObject(value)) return 'must be an object';
    for (const key of Object.keys(value)) {
      if (!name(key)) return `invalid name "${key}"`;
    }
    return null;
  },
});

const integer = (min, max = 2147483647) => ({
  type: 'number',
  validate: (value) =>
    (Number.isInteger(value) && value >= min && value <= max) ||
    `must be an integer from ${min} to ${max}`,
});

const duration = integer(0);
const positive = integer(1);
const queue = record({
  concurrency: positive,
  size: duration,
  timeout: duration,
});
const timeouts = record({ bind: duration, request: duration });

module.exports = {
  schema,
  record,
  dictionary,
  name,
  duration,
  positive,
  queue,
  timeouts,
};

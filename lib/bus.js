'use strict';

const { metarhia } = require('./deps.js');
const { serializeArguments, httpApiCall } = metarhia.metautil;
const { createSchema, checkSchema } = require('./procedure.js');

const DOT_SEGMENTS = ['.', '..'];

const isMissing = (value) => value === undefined || value === null;

// One path segment, empty when invalid: a value can not add segments,
// a query or a fragment, or go up
const toSegment = (value) => {
  if (isMissing(value)) return '';
  const segment = encodeURIComponent(value);
  return DOT_SEGMENTS.includes(segment) ? '' : segment;
};

const prepare = (unit, application) => {
  const { query = {} } = unit;
  const parameters = createSchema(unit.parameters, application);
  const queryParams = createSchema(query.params, application);
  const returns = createSchema(unit.returns, application);
  const method = async (args = {}) => {
    if (parameters) {
      const error = checkSchema(parameters, args, 'parameters');
      if (error) return error;
    }
    if (queryParams) {
      const error = checkSchema(queryParams, args, 'query');
      if (error) return error;
    }
    const service = method.parent['.service'];
    const verb = unit.method.get ? 'get' : 'post';
    const target = [service.url, unit.method[verb]];
    const pathNames = unit.method.path ?? [];
    for (let i = 0; i < pathNames.length; i++) {
      const name = pathNames[i];
      const segment = toSegment(args[name]);
      if (!segment) return new Error(`Invalid path argument: ${name}`);
      target.push(segment);
    }
    let url = target.join('/');
    if (unit.query) {
      const prefix = query.prefix ?? '';
      const suffix = query.suffix ?? '';
      const search = new URLSearchParams();
      const names = Object.keys(query.params);
      for (let i = 0; i < names.length; i++) {
        const param = names[i];
        const value = args[param];
        if (isMissing(value)) continue;
        search.set(`${prefix}${param}${suffix}`, value);
      }
      if (search.size > 0) url = `${url}?${search}`;
    }
    const fields = unit.method.body;
    const body = fields ? serializeArguments(fields, args) : undefined;
    const options = { method: verb.toUpperCase(), headers: unit.headers, body };
    const result = await httpApiCall(url, options);
    if (returns) return checkSchema(returns, result, 'result') || result;
    return result;
  };
  const names = Object.keys(unit);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    method[name] = unit[name];
  }
  return method;
};

module.exports = { prepare };

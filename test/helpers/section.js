'use strict';

const fs = require('node:fs');
const path = require('node:path');

const toSection = (value) => `(${JSON.stringify(value, null, 2)});\n`;

// An API file, fields: its other exports, each with a comma behind
const publicMethod = (body, fields = '') =>
  `({ access: 'public', ${fields} method: async (args) => { ${body} } });`;

const readFixture = (name) => {
  const file = path.join(__dirname, '..', 'fixtures', name);
  return fs.readFileSync(file, 'utf8');
};

module.exports = { toSection, publicMethod, readFixture };

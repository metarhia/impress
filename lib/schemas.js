'use strict';

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');

// Files of the directory itself, one below it holds no schemas
class Schemas extends Place {
  constructor(name, application) {
    super(name, application);
    this.model = null;
  }

  isSchema(filePath) {
    const name = this.relative(filePath);
    const isNested = name.includes(node.path.sep);
    return !isNested && name.endsWith('.js') && !name.startsWith('.');
  }

  async load(targetPath = this.path) {
    if (targetPath !== this.path) return;
    await super.load();
    this.model = await metarhia.metaschema.loadModel(this.path);
  }

  get(key) {
    return this.model.entities.get(key);
  }

  async read(filePath) {
    if (!this.model || !this.isSchema(filePath)) return null;
    return metarhia.metaschema.loadSchema(filePath);
  }

  install(filePath, schema) {
    this.model.entities.set(node.path.basename(filePath, '.js'), schema);
    this.model.preprocess();
  }

  remove(filePath) {
    if (!this.model || !this.isSchema(filePath)) return;
    const name = node.path.basename(filePath, '.js');
    this.model.entities.delete(name);
    this.model.order.delete(name);
  }
}

module.exports = { Schemas };

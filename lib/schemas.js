'use strict';

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');

const isSchema = (filePath) => {
  const name = node.path.basename(filePath);
  return name.endsWith('.js') && !name.startsWith('.');
};

class Schemas extends Place {
  constructor(name, application) {
    super(name, application);
    this.model = null;
  }

  // A directory added later extends the model through change()
  async load(targetPath) {
    await super.load(targetPath);
    if (this.model) return;
    this.model = await metarhia.metaschema.loadModel(this.path);
  }

  get(key) {
    return this.model.entities.get(key);
  }

  async read(filePath) {
    if (!this.model || !isSchema(filePath)) return null;
    return metarhia.metaschema.loadSchema(filePath);
  }

  install(filePath, schema) {
    this.model.entities.set(node.path.basename(filePath, '.js'), schema);
    this.model.preprocess();
  }

  remove(filePath) {
    if (!this.model || !isSchema(filePath)) return;
    const name = node.path.basename(filePath, '.js');
    this.model.entities.delete(name);
    this.model.order.delete(name);
  }
}

module.exports = { Schemas };

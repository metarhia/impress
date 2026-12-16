'use strict';

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');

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

  delete(filePath) {
    if (!this.model) return;
    const name = node.path.basename(filePath, '.js');
    if (name.startsWith('.')) return;
    this.model.entities.delete(name);
    this.model.order.delete(name);
  }

  async change(filePath) {
    if (!this.model) return;
    if (!filePath.endsWith('.js')) return;
    const name = node.path.basename(filePath, '.js');
    if (name.startsWith('.')) return;
    const schema = await metarhia.metaschema.loadSchema(filePath);
    this.model.entities.set(name, schema);
    this.model.preprocess();
  }
}

module.exports = { Schemas };

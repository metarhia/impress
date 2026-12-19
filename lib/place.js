'use strict';

const { node, metarhia } = require('./deps.js');

class Place {
  constructor(name, application) {
    this.name = name;
    this.path = application.absolute(name);
    this.application = application;
  }

  relative(filePath) {
    return filePath.substring(this.path.length + 1);
  }

  async load(targetPath = this.path) {
    const isRoot = targetPath === this.path;
    if (isRoot) await metarhia.metautil.ensureDirectory(this.path);
    await this.scan(targetPath);
  }

  // A file that fails to load is logged and leaves the others loaded
  async scan(targetPath) {
    const { application } = this;
    application.watcher.watch(targetPath);
    const console = application.console ?? global.console;
    const logError = (error) => void console.error(error.stack);
    const options = { withFileTypes: true };
    const files = await node.fsp.readdir(targetPath, options).catch(logError);
    if (!files) return;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const { name } = file;
      if (name.startsWith('.eslint')) continue;
      const filePath = node.path.join(targetPath, name);
      if (file.isDirectory()) await this.scan(filePath);
      else await this.change(filePath).catch(logError);
    }
  }
}

module.exports = { Place };

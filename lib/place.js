'use strict';

const { node, metarhia } = require('./deps.js');

// Files of one directory. A subclass turns a file into its content in read
// and puts it in place in install, which can not be interrupted. Null is a
// file of another kind. A file that can not be read is never installed, so
// its last valid content stays.
class Place {
  constructor(name, application) {
    this.name = name;
    this.path = application.absolute(name);
    this.application = application;
    // The last read of each file that has not ended yet
    this.reads = new Map();
  }

  relative(filePath) {
    return filePath.substring(this.path.length + 1);
  }

  // Loads all files it can, then fails if some of them are broken
  async load(targetPath = this.path) {
    const isRoot = targetPath === this.path;
    if (isRoot) await metarhia.metautil.ensureDirectory(this.path);
    const failed = await this.scan(targetPath);
    if (!failed) return;
    throw new Error(`Can not load ${this.name}, broken files: ${failed}`);
  }

  // Logs each failure and returns their number
  async scan(targetPath) {
    const { application } = this;
    application.watcher.watch(targetPath);
    const console = application.console ?? global.console;
    const options = { withFileTypes: true };
    let failed = 0;
    const onError = (error) => {
      failed++;
      console.error(error.stack);
      return [];
    };
    const files = await node.fsp.readdir(targetPath, options).catch(onError);
    for (const file of files) {
      const { name } = file;
      if (name.startsWith('.eslint')) continue;
      const filePath = node.path.join(targetPath, name);
      if (file.isDirectory()) failed += await this.scan(filePath);
      else await this.change(filePath).catch(onError);
    }
    return failed;
  }

  // Reads of one file can overlap and end in any order. Only the last one
  // counts, and none after the file is deleted, so nothing old comes back.
  async change(filePath) {
    const read = this.read(filePath);
    this.reads.set(filePath, read);
    const isLast = () => this.reads.get(filePath) === read;
    try {
      const content = await read;
      if (content && isLast()) this.install(filePath, content);
    } catch (error) {
      if (!isLast()) return;
      // A subclass can drop the old content or mark the file as broken
      if (this.refuse) this.refuse(filePath);
      throw error;
    } finally {
      if (isLast()) this.reads.delete(filePath);
    }
  }

  // A file or a directory with everything in it
  delete(filePath) {
    const inside = filePath + node.path.sep;
    for (const name of this.reads.keys()) {
      if (name === filePath || name.startsWith(inside)) this.reads.delete(name);
    }
    this.remove(filePath);
  }
}

module.exports = { Place };

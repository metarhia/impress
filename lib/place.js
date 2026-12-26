'use strict';

const { node, metarhia } = require('./deps.js');

// A file or anything in the directory
const isWithin = (name, target) =>
  name === target || name.startsWith(target + node.path.sep);

// Settings of ESLint lie beside the code and are no part of the application.
// The path is that in the place, a directory is ignored with all its files
const isIgnored = (relative) =>
  relative.split(node.path.sep).some((name) => name.startsWith('.eslint'));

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
    // Files that a scan reads at once. Their order never changes, but code
    // runs when it is read, so only a place of plain data can have more
    this.parallel = 1;
  }

  relative(filePath) {
    return filePath.substring(this.path.length + 1);
  }

  // Loads all files it can, then fails if some of them are broken
  async load(targetPath = this.path) {
    const isRoot = targetPath === this.path;
    if (isRoot) await metarhia.metautil.ensureDirectory(this.path);
    else if (isIgnored(this.relative(targetPath))) return;
    const failed = await this.scan(targetPath);
    if (!failed) return;
    throw new Error(`Can not load ${this.name}, broken files: ${failed}`);
  }

  // Logs each failure and returns their number
  async scan(targetPath) {
    const { application, parallel } = this;
    application.watcher.watch(targetPath);
    const options = { withFileTypes: true };
    let failed = 0;
    const onError = (error) => {
      failed++;
      application.console.error(error.stack);
      return [];
    };
    const files = await node.fsp.readdir(targetPath, options).catch(onError);
    let reading = 0;
    let previous = null;
    for (const file of files) {
      const { name } = file;
      if (isIgnored(name)) continue;
      const filePath = node.path.join(targetPath, name);
      const isFile = !file.isDirectory();
      if (isFile) {
        previous = this.change(filePath, previous).catch(onError);
        reading++;
        if (reading < parallel) continue;
      }
      await previous;
      previous = null;
      reading = 0;
      // No read is left that could count a failure during this wait
      if (!isFile) failed += await this.scan(filePath);
    }
    await previous;
    return failed;
  }

  // Reads of one file can overlap and end in any order. Only the last one
  // counts, and none after the file is deleted, so nothing old comes back.
  // In a scan each file also waits for the previous one to be in its place.
  // The watcher reports ignored files too.
  async change(filePath, previous = null) {
    if (isIgnored(this.relative(filePath))) return;
    const read = this.read(filePath);
    this.reads.set(filePath, read);
    const isLast = () => this.reads.get(filePath) === read;
    try {
      if (previous) await Promise.allSettled([read, previous]);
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
    for (const name of this.reads.keys()) {
      if (isWithin(name, filePath)) this.reads.delete(name);
    }
    this.remove(filePath);
  }
}

module.exports = { isWithin, Place };

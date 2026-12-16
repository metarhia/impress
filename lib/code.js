'use strict';

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');
const bus = require('./bus.js');

const isTest = (filePath) => filePath.endsWith('.test.js');

const isAsync = (value) => value.constructor.name === 'AsyncFunction';

// The hook is start.js of a module or the method start of any file
const startOf = (names, unit) => {
  if (names[1] === 'start') return unit;
  return typeof unit.start === 'function' ? unit.start.bind(unit) : null;
};

class Code extends Place {
  constructor(name, application) {
    super(name, application);
    this.tree = {};
  }

  // A failed hook is logged by execute, the next ones still run
  async stop() {
    const names = Object.keys(this.tree);
    for (let i = 0; i < names.length; i++) {
      const { stop } = this.tree[names[i]];
      if (typeof stop !== 'function') continue;
      await this.application.execute(stop).catch(() => {});
    }
  }

  // Runs the hook of a module that stays removed after the watch timeout
  stopModule(name, stop) {
    const timeout = this.application.config.lifecycle.watch;
    setTimeout(() => {
      if (this.tree[name] !== undefined) return;
      this.application.execute(stop).catch(() => {});
    }, timeout);
  }

  // Start hooks run once, at the start of the application
  set(relPath, unit) {
    const { application } = this;
    const names = metarhia.metautil.parsePath(relPath);
    const start = startOf(names, unit);
    if (start && !isAsync(start)) {
      throw new Error(`${relPath}: start expected to be async function`);
    }
    const name = names.pop();
    let level = this.tree;
    for (const folder of names) {
      level[folder] ??= { parent: level };
      level = level[folder];
    }
    unit.parent = level;
    level[name] = unit;
    if (start && application.initialization) application.starts.push(start);
  }

  remove(filePath) {
    const names = metarhia.metautil.parsePath(this.relative(filePath));
    const last = names.length - 1;
    let level = this.tree;
    for (let depth = 0; depth < last; depth++) {
      level = level[names[depth]];
      if (level === undefined) return;
    }
    const name = names[last];
    const entry = level[name];
    // The hook is stop.js of a module or a method of a removed module
    const isHook = last === 1 && name === 'stop';
    const hook = isHook ? entry : null;
    const stop = last === 0 ? entry?.stop : hook;
    if (typeof stop === 'function') this.stopModule(names[0], stop);
    delete level[name];
  }

  async read(filePath) {
    const { application, name } = this;
    if (!filePath.endsWith('.js')) return null;
    if (node.path.basename(filePath).startsWith('.eslint')) return null;
    if (isTest(filePath) && application.mode !== 'test') return null;
    const options = { context: application.sandbox, filename: filePath };
    const { exports } = await metarhia.metavm.readScript(filePath, options);
    return name === 'bus' ? bus.prepare(exports, application) : exports;
  }

  install(filePath, unit) {
    this.set(this.relative(filePath), unit);
    if (isTest(filePath)) this.application.tests.push(unit);
  }
}

module.exports = { Code };

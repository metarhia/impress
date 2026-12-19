'use strict';

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');
const bus = require('./bus.js');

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

  set(relPath, unit) {
    const names = metarhia.metautil.parsePath(relPath);
    let level = this.tree;
    const last = names.length - 1;
    for (let depth = 0; depth <= last; depth++) {
      const name = names[depth];
      let next = level[name];
      const isLeaf = depth === last;
      if (isLeaf) {
        next = unit;
        unit.parent = level;
      }
      if (next === undefined) next = { parent: level };
      level[name] = next;
      let start = unit.start ?? null;
      if (start) start = start.bind(unit);
      if (depth === 1 && name === 'start') start = unit;
      const shouldRegister = start && (isLeaf || name === 'start');
      if (shouldRegister) {
        const isAsync = start.constructor.name === 'AsyncFunction';
        if (isAsync) {
          this.application.starts.push(start);
        } else {
          const msg = `${relPath}/start expected to be async function`;
          this.application.console.error(msg);
        }
      }
      level = next;
    }
  }

  delete(filePath) {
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

  async change(filePath) {
    if (!filePath.endsWith('.js')) return;
    if (node.path.basename(filePath).startsWith('.eslint')) return;
    const { application, name } = this;
    const isTest = filePath.endsWith('.test.js');
    if (isTest && application.mode !== 'test') return;
    const options = { context: application.sandbox, filename: filePath };
    try {
      const { exports } = await metarhia.metavm.readScript(filePath, options);
      const exp = name === 'bus' ? bus.prepare(exports, application) : exports;
      this.set(this.relative(filePath), exp);
      if (isTest) application.tests.push(exp);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        application.console.error(error.stack);
      }
    }
  }
}

module.exports = { Code };

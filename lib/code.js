'use strict';

const { metarhia } = require('./deps.js');
const { Place, isWithin } = require('./place.js');
const bus = require('./bus.js');

const isTest = (filePath) => filePath.endsWith('.test.js');

const isAsync = (value) => value.constructor.name === 'AsyncFunction';

// The hook is start.js of a module or the method start of any file
const startOf = (names, unit) => {
  if (typeof unit.start === 'function') return unit.start.bind(unit);
  return names.length > 1 && names.at(-1) === 'start' ? unit : null;
};

const lookup = (tree, names) => {
  let level = tree;
  for (let i = 0; i < names.length; i++) {
    level = level[names[i]];
    if (level === undefined) break;
  }
  return level;
};

class Code extends Place {
  constructor(name, application) {
    super(name, application);
    this.tree = {};
    this.starts = new Map();
    this.stops = new Map();
    this.pendingStops = new Set();
  }

  // A scan and the watcher can both read a file before the hooks run.
  takeStarts() {
    if (!this.starts) return [];
    const hooks = Array.from(this.starts.values());
    this.starts = null;
    return hooks;
  }

  // A failed hook is logged by execute, the next ones still run
  async stop() {
    const hooks = Array.from(this.stops.values());
    this.stops.clear();
    for (let i = 0; i < hooks.length; i++) clearTimeout(hooks[i].timer);
    for (let i = 0; i < hooks.length; i++) await this.stopModule(hooks[i]);
    await Promise.all(this.pendingStops);
  }

  async stopModule({ names, method, receiver, timer }) {
    // Removing stop.js alone does not remove its directory
    if (timer && lookup(this.tree, names) !== undefined) return;
    await this.application.execute(method, receiver).catch(() => {});
  }

  // Track files, never walk the application objects they export
  rememberStop(relPath, names, unit, paired) {
    const previous = this.stops.get(relPath);
    if (previous) {
      clearTimeout(previous.timer);
      previous.timer = null;
      // A replacement does not start. The original still owns its resources.
      if (previous.paired && !this.starts) return;
    }
    const namedStop = names.length > 1 && names.at(-1) === 'stop';
    const isHook = namedStop && typeof unit === 'function';
    const method = isHook ? unit : unit.stop;
    if (typeof method !== 'function') {
      this.stops.delete(relPath);
      return;
    }
    const receiver = isHook ? unit.parent : unit;
    const target = isHook ? names.slice(0, -1) : names;
    const hook = { names: target, method, receiver, paired, timer: null };
    this.stops.set(relPath, hook);
  }

  // Start hooks run once, at the start of the application
  set(relPath, unit) {
    const names = metarhia.metautil.parsePath(relPath);
    // In bus, start.js and stop.js name remote methods.
    const isBus = this.name === 'bus';
    const start = isBus ? null : startOf(names, unit);
    if (start && !isAsync(start)) {
      throw new Error(`${relPath}: start expected to be async function`);
    }
    const name = names.at(-1);
    let level = this.tree;
    for (let i = 0; i < names.length - 1; i++) {
      const folder = names[i];
      level[folder] ??= { parent: level };
      level = level[folder];
    }
    unit.parent = level;
    const paired = Boolean(start && this.starts);
    if (!isBus) this.rememberStop(relPath, names, unit, paired);
    level[name] = unit;
    if (paired) this.starts.set(relPath, start);
    else this.starts?.delete(relPath);
  }

  remove(filePath) {
    const relPath = this.relative(filePath);
    const names = metarhia.metautil.parsePath(relPath);
    const level = lookup(this.tree, names.slice(0, -1));
    if (!level) return;
    delete level[names.at(-1)];
    if (this.starts) {
      for (const path of this.starts.keys()) {
        if (!isWithin(path, relPath)) continue;
        this.starts.delete(path);
        this.stops.delete(path);
      }
    }
    for (const path of this.stops.keys()) {
      if (!isWithin(path, relPath)) continue;
      const hook = this.stops.get(path);
      if (hook.timer) continue;
      hook.timer = setTimeout(async () => {
        this.stops.delete(path);
        const pending = this.stopModule(hook);
        this.pendingStops.add(pending);
        try {
          await pending;
        } finally {
          this.pendingStops.delete(pending);
        }
      }, this.application.config.lifecycle.watch);
    }
  }

  async read(filePath) {
    const { application, name } = this;
    if (!filePath.endsWith('.js')) return null;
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

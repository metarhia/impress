'use strict';

const { node, npm, metarhia } = require('./deps.js');
const { EMPTY_CONTEXT, Procedure } = require('./procedure.js');
const { Place } = require('./place.js');
const { isListed } = require('./protection.js');

const splitPath = (relative) => {
  const [folder, file] = relative.split(node.path.sep);
  const base = file ? folder : node.path.basename(folder, '.js');
  const unit = base.includes('.') ? base : `${base}.1`;
  return { unit, file };
};

const unitVersion = (unitName) => {
  const [name, ver] = unitName.split('.');
  return { name, version: parseInt(ver, 10) };
};

class Api extends Place {
  constructor(name, application) {
    super(name, application);
    this.collection = Object.create(null);
    this.signatures = Object.create(null);
  }

  async createScript(fileName) {
    try {
      const code = await node.fsp.readFile(fileName, 'utf8');
      if (!code) return null;
      const src = `context => ${code}`;
      const options = { context: this.application.sandbox };
      const { MetaScript } = metarhia.metavm;
      const { exports } = new MetaScript(fileName, src, options);
      return exports;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.application.console.error(error.stack);
      }
      return null;
    }
  }

  // A file takes its method away, a unit file or a directory all methods
  // of the unit. Another version may own the internal name of a method
  delete(filePath) {
    const { unit: unitName, file } = splitPath(this.relative(filePath));
    if (file && !file.endsWith('.js')) return;
    const { name, version } = unitVersion(unitName);
    const methods = this.collection[name]?.[version];
    if (!methods) return;
    const single = file ? node.path.basename(file, '.js') : '';
    const names = single ? [single] : Object.keys(methods);
    const internalUnit = this.application.sandbox.api[name];
    const signatures = this.signatures[unitName];
    for (const methodName of names) {
      const proc = methods[methodName];
      if (!proc) continue;
      delete methods[methodName];
      if (signatures) delete signatures[methodName];
      const internal = proc.method || proc.exports;
      if (internalUnit[methodName] === internal) {
        delete internalUnit[methodName];
      }
    }
  }

  async change(filePath) {
    if (!filePath.endsWith('.js')) return;
    const script = await this.createScript(filePath);
    if (!script) return;
    const { application } = this;
    const unit = script(EMPTY_CONTEXT);
    const relPath = this.relative(filePath);
    const { unit: unitName, file } = splitPath(relPath);
    if (file) {
      const name = node.path.basename(file, '.js');
      const proc = new Procedure(script, 'method', application, unit);
      return void this.changeUnit(unitName, name, proc);
    }
    if (unit.plugin) return void this.loadPlugin(unitName, unit);
    const names = Object.keys(unit);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const proc = new Procedure(script, name, application, unit);
      this.changeUnit(unitName, name, proc);
    }
  }

  loadPlugin(unitName, unit) {
    const parts = unit.plugin.split('/');
    const library = parts[0];
    const pluginName = parts[1];
    const lib = metarhia[library] || npm[library];
    if (!lib || !lib.plugins) return;
    const pluginSrc = lib.plugins[pluginName];
    if (!pluginSrc) return;
    const context = this.application.sandbox;
    const options = { context };
    const vm = metarhia.metavm;
    const { exports } = vm.createScript(pluginName, pluginSrc, options);
    const plugin = exports(unit);
    const names = Object.keys(plugin);
    for (let i = 0; i < names.length; i++) {
      const methodName = names[i];
      const script = plugin[methodName];
      const proc = new Procedure(script, methodName, this.application);
      this.changeUnit(unitName, methodName, proc);
    }
  }

  changeUnit(unitName, name, proc) {
    const { name: unit, version } = unitVersion(unitName);
    proc.protect = isListed(this.application.config, unit, name);
    proc.target = Object.freeze({ unit, method: name });
    const { internalUnit, methods } = this.prepareUnit(unit, version);
    methods[name] = proc;
    const { method, exports } = proc;
    internalUnit[name] = method || exports;
    if (method) {
      this.signatures[unitName] ??= Object.create(null);
      this.signatures[unitName][name] = metarhia.metautil.getSignature(method);
    }
  }

  prepareUnit(name, version) {
    const { api } = this.application.sandbox;
    let unit = this.collection[name] ?? null;
    if (!unit) {
      unit = { default: version };
      this.collection[name] = unit;
      api[name] = Object.create(null);
    }
    if (version > unit.default) unit.default = version;
    unit[version] ??= Object.create(null);
    return { internalUnit: api[name], methods: unit[version] };
  }
}

module.exports = { Api };

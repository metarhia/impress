'use strict';

const { node, npm, metarhia } = require('./deps.js');
const { EMPTY_CONTEXT, Procedure } = require('./procedure.js');
const { Place } = require('./place.js');

const parseVersion = (text) => parseInt(text, 10) || 0;

// api/unit.js, api/unit.2.js or api/unit.2/method.js, the version is 1
// by default. The file name is empty for a file with a whole unit.
const parsePath = (relative) => {
  const [folder, file] = relative.split(node.path.sep);
  const base = file ? folder : node.path.basename(folder, '.js');
  const [unit, version = '1'] = base.split('.');
  const method = file ? node.path.basename(file, '.js') : '';
  return { unit, version: parseVersion(version), method };
};

const valueOf = ({ method, exports }) => method || exports;

class Api extends Place {
  constructor(name, application) {
    super(name, application);
    // The methods that each file gives. All below is built from it.
    this.files = new Map();
    // unit: { default: version, [version]: { method: Procedure } }
    this.collection = Object.create(null);
  }

  async createScript(fileName) {
    const code = await node.fsp.readFile(fileName, 'utf8');
    if (!code) throw new SyntaxError(`File ${fileName} is empty`);
    const src = `context => ${code}`;
    const options = { context: this.application.sandbox };
    const { MetaScript } = metarhia.metavm;
    const { exports } = new MetaScript(fileName, src, options);
    return exports;
  }

  async read(filePath) {
    if (!filePath.endsWith('.js')) return null;
    const script = await this.createScript(filePath);
    const { unit, version, method } = parsePath(this.relative(filePath));
    const exports = script(EMPTY_CONTEXT);
    const methods = new Map();
    const add = (name, script, key, exports) => {
      const proc = new Procedure(script, key, this.application, exports);
      methods.set(name, proc.assign(unit, name));
    };
    if (method) {
      add(method, script, 'method', exports);
    } else if (exports.plugin) {
      const plugin = this.createPlugin(exports);
      for (const name of Object.keys(plugin)) add(name, plugin[name], name);
    } else {
      for (const name of Object.keys(exports)) add(name, script, name, exports);
    }
    return { unit, version, methods };
  }

  createPlugin(unit) {
    const [library, name] = unit.plugin.split('/');
    const lib = metarhia[library] || npm[library];
    const source = lib?.plugins?.[name];
    if (!source) throw new Error(`Plugin ${unit.plugin} is not found`);
    const options = { context: this.application.sandbox };
    const { exports } = metarhia.metavm.createScript(name, source, options);
    return exports(unit);
  }

  install(filePath, content) {
    this.files.set(filePath, content);
    this.rebuild(content.unit);
  }

  // A broken file without a valid predecessor keeps its place empty, so
  // a call never falls back to an older version that may be less strict
  refuse(filePath) {
    if (this.files.has(filePath)) return;
    const { unit, version } = parsePath(this.relative(filePath));
    this.install(filePath, { unit, version, methods: new Map() });
  }

  // A file takes its methods away, a directory those of its files
  remove(filePath) {
    const inside = filePath + node.path.sep;
    const units = new Set();
    for (const name of this.files.keys()) {
      if (name !== filePath && !name.startsWith(inside)) continue;
      units.add(this.files.get(name).unit);
      this.files.delete(name);
    }
    for (const unit of units) this.rebuild(unit);
  }

  // One synchronous step, a call finds either the old methods or the new
  rebuild(name) {
    const unit = { default: -1 };
    for (const file of this.files.values()) {
      if (file.unit !== name) continue;
      unit.default = Math.max(unit.default, file.version);
      unit[file.version] ??= Object.create(null);
      const methods = unit[file.version];
      for (const pair of file.methods) methods[pair[0]] = pair[1];
    }
    const previous = this.collection[name];
    const isFound = unit.default !== -1;
    if (isFound) this.collection[name] = unit;
    else delete this.collection[name];
    this.#publish(name, previous?.[previous.default], unit[unit.default]);
  }

  // Application code calls the default version as api.unit.method. It may
  // keep the object of a unit and its own fields in it, like the provider
  // in api.auth, so only the methods of files change.
  #publish(name, before = {}, after = {}) {
    const { api } = this.application.sandbox;
    api[name] ??= Object.create(null);
    const unit = api[name];
    for (const key of Object.keys(before)) delete unit[key];
    for (const key of Object.keys(after)) unit[key] = valueOf(after[key]);
    if (!Object.keys(unit).length) delete api[name];
  }

  // Methods of a version, of the highest one for '*'
  getMethods(name, ver) {
    const unit = this.collection[name];
    if (!unit) return null;
    const version = ver === '*' ? unit.default : parseVersion(ver);
    return unit[version] ?? null;
  }

  getMethod(name, ver, method) {
    const methods = this.getMethods(name, ver);
    return methods?.[method] ?? null;
  }

  signatures(name, ver) {
    const methods = this.getMethods(name, ver) ?? {};
    const result = {};
    for (const key of Object.keys(methods)) {
      const { signature } = methods[key];
      if (signature) result[key] = signature;
    }
    return result;
  }
}

module.exports = { Api };

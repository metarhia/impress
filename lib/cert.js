'use strict';

const { node, metarhia, wt } = require('./deps.js');
const { Place } = require('./place.js');

const matchDomain = metarhia.metacom.matchDomain;

const IP_MARK = 'IP Address:';
// A folder without these files has no certificate
const MISSING = ['ENOENT', 'ENOTDIR'];

const ipNames = (cert) => {
  const san = cert.subjectAltName || '';
  const entries = san.split(', ');
  const names = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.startsWith(IP_MARK)) continue;
    names.push(entry.slice(IP_MARK.length));
  }
  return names;
};

const patternRank = (pattern) => {
  if (pattern.startsWith('*.')) return 1;
  if (pattern.startsWith('.')) return 2;
  return 0;
};

const selectContext = (domains, servername) => {
  let best = null;
  let bestRank = 3;
  for (const name of domains.keys()) {
    const matched = matchDomain([name], servername);
    if (!matched) continue;
    const rank = patternRank(name);
    if (rank >= bestRank) continue;
    best = domains.get(name);
    bestRank = rank;
    if (bestRank === 0) return best;
  }
  return best;
};

// One certificate per folder: key.pem and cert.pem
class Cert extends Place {
  constructor(name, application) {
    super(name, application);
    this.loaded = new Map();
    this.domains = new Map();
    this.pending = new Map();
  }

  contextFor(servername) {
    return selectContext(this.domains, servername);
  }

  folderOf(filePath) {
    return this.relative(filePath).split(node.path.sep)[0];
  }

  // A folder added later is loaded alone
  async load(targetPath = this.path) {
    if (targetPath !== this.path) {
      await this.update(this.folderOf(targetPath));
      return;
    }
    await metarhia.metautil.ensureDirectory(this.path);
    this.application.watcher.watch(this.path);
    const options = { withFileTypes: true };
    const entries = await node.fsp.readdir(this.path, options);
    for (const entry of entries) {
      if (entry.isDirectory()) await this.update(entry.name);
    }
  }

  change(filePath) {
    return this.update(this.folderOf(filePath));
  }

  delete(filePath) {
    return this.update(this.folderOf(filePath));
  }

  // Null when the folder has no certificate files
  async read(folder) {
    const dir = node.path.join(this.path, folder);
    try {
      const key = await node.fsp.readFile(node.path.join(dir, 'key.pem'));
      const cert = await node.fsp.readFile(node.path.join(dir, 'cert.pem'));
      return { key, cert };
    } catch (error) {
      if (MISSING.includes(error.code)) return null;
      throw error;
    }
  }

  create({ key, cert }) {
    const x509 = new node.crypto.X509Certificate(cert);
    const names = metarhia.metautil.getX509names(x509);
    const domains = names.concat(ipNames(x509));
    const context = node.tls.createSecureContext({ key, cert });
    if (wt.threadId === 1) {
      const list = domains.join(', ');
      this.application.console.log(`Load certificate for: ${list}`);
    }
    return { domains, context };
  }

  async update(folder) {
    const previous = this.pending.get(folder);
    const load = () => this.reload(folder);
    const next = previous ? previous.then(load, load) : load();
    this.pending.set(folder, next);
    try {
      await next;
    } finally {
      if (this.pending.get(folder) === next) this.pending.delete(folder);
    }
  }

  // A folder without its files loses the certificate. Files that can not
  // be used, such as a key renewed before its certificate, keep the old one
  async reload(folder) {
    try {
      const files = await this.read(folder);
      if (files) this.loaded.set(folder, this.create(files));
      else this.loaded.delete(folder);
    } catch (error) {
      this.application.console.error(error.stack);
      return;
    }
    const ordered = Array.from(this.loaded.keys()).toSorted();
    const found = new Map();
    for (let i = 0; i < ordered.length; i++) {
      const { domains, context } = this.loaded.get(ordered[i]);
      for (let j = 0; j < domains.length; j++) found.set(domains[j], context);
    }
    this.domains = found;
  }
}

module.exports = { Cert };

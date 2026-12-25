'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const OPTIONS = ['-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'];

// Makes key.pem and cert.pem, the first name is the subject
const writeCert = (dir, names) => {
  fs.mkdirSync(dir, { recursive: true });
  const alt = names.map((name) => `DNS:${name}`).join(',');
  const out = path.join(dir, 'cert.pem');
  const files = ['-keyout', path.join(dir, 'key.pem'), '-out', out];
  const subject = ['-subj', `/CN=${names[0]}`];
  const extension = ['-addext', `subjectAltName=${alt}`];
  const args = ['req', ...OPTIONS, ...files, ...subject, ...extension];
  execFileSync('openssl', args, { stdio: 'ignore' });
};

module.exports = { writeCert };

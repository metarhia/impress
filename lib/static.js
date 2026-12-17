'use strict';

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');
const { path, stream, http, fsp, fs } = node;
const { STATUS_CODES } = http;
const { metautil } = metarhia;
const { Readable, pipeline } = stream;
const { createReadStream } = fs;

const MAX_FILE_SIZE = '10 mb';
const MAX_FIND_DEPTH = 64;

const MIME_TYPES = {
  bin: 'application/octet-stream',
  htm: 'text/html',
  html: 'text/html',
  shtml: 'text/html',
  json: 'application/json',
  xml: 'text/xml',
  js: 'application/javascript',
  mjs: 'application/javascript',
  css: 'text/css',
  txt: 'text/plain',
  csv: 'text/csv',
  ics: 'text/calendar',
  avif: 'image/avif',
  bmp: 'image/x-ms-bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpg: 'image/jpg',
  png: 'image/png',
  svg: 'image/svg+xml',
  svgz: 'image/svg+xml',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  webp: 'image/webp',
  aac: 'audio/aac',
  m4a: 'audio/x-m4a',
  mid: 'audio/midi',
  midi: 'audio/midi',
  mp3: 'audio/mpeg',
  oga: 'audio/ogg',
  ra: 'audio/x-realaudio',
  wav: 'audio/wav',
  weba: 'audio/webm',
  '3gpp': 'video/3gpp',
  '3gp': 'video/3gpp',
  asf: 'video/x-ms-asf',
  avi: 'video/x-msvideo',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  ogv: 'video/ogg',
  webm: 'video/webm',
  otf: 'font/otf',
  ttf: 'font/ttf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
  gz: 'application/gzip',
  zip: 'application/zip',
};

const STATUS_CACHE = new Map();

const status = (code) => {
  let file = STATUS_CACHE.get(code);
  if (file) return file;
  const statusText = STATUS_CODES[code] || 'Unknown error';
  const data = Buffer.from(`<!DOCTYPE html>
<html><head><title>${code} ${statusText}</title></head>
<body><h1>${code} ${statusText}</h1></body></html>`);
  file = { data, stat: null, code };
  STATUS_CACHE.set(code, file);
  return file;
};

// Inclusive positions, null when the file has no such bytes
const resolveRange = ({ start, end, tail }, size) => {
  const last = size - 1;
  const isTail = tail !== undefined;
  const from = isTail ? Math.max(0, size - tail) : start;
  const to = isTail ? last : Math.min(end ?? last, last);
  return from > to ? null : { start: from, end: to, size };
};

// The path of a request URL, empty when its encoding is broken
const decodePath = (url) => {
  const pathname = metautil.split(url, '?')[0];
  try {
    return decodeURIComponent(pathname);
  } catch {
    return '';
  }
};

// A regular file inside the root, null for anything else
const statInside = async (root, absPath) => {
  if (!absPath.startsWith(root + path.sep)) return null;
  const stat = await fsp.stat(absPath).catch(() => null);
  return stat?.isFile() ? stat : null;
};

const readPart = (cached, absPath, part) => {
  if (cached) return cached.subarray(part.start, part.end + 1);
  return createReadStream(absPath, part);
};

class Static extends Place {
  // Files over maxFileSize bytes are read from the disk for each request.
  // The default -1 takes cache.maxFileSize at the first file
  constructor(name, application, options = {}) {
    super(name, application);
    this.files = new Map();
    this.maxFileSize = options.maxFileSize ?? -1;
  }

  get(key) {
    return this.files.get(key);
  }

  getKey(filePath) {
    const key = filePath.substring(this.path.length);
    return metautil.replace(key, path.sep, '/');
  }

  delete(filePath) {
    const key = this.getKey(filePath);
    if (this.files.delete(key)) return;
    // Moving a directory away reports the directory without its files
    const prefix = `${key}/`;
    for (const name of this.files.keys()) {
      if (name.startsWith(prefix)) this.files.delete(name);
    }
  }

  async change(filePath) {
    if (this.maxFileSize === -1) {
      const configured = this.application.config?.cache?.maxFileSize;
      const size = configured || MAX_FILE_SIZE;
      this.maxFileSize = metautil.sizeToBytes(size);
    }
    try {
      const stat = await fsp.stat(filePath);
      const key = this.getKey(filePath);
      // Pages like .404.html and .virtual.html are answered from memory only
      const isPage = path.basename(filePath).startsWith('.');
      const isCached = isPage || stat.size <= this.maxFileSize;
      const data = isCached ? await fsp.readFile(filePath) : null;
      this.files.set(key, { data, stat });
    } catch {
      this.delete(filePath);
    }
  }

  find(requestPath, code, isParent = false, depth = 0) {
    if (depth > MAX_FIND_DEPTH) return status(code || 404);
    let filePath = requestPath;
    const root = requestPath === '/';
    if (code) {
      const fileName = `.${code}.html`;
      filePath = path.posix.join(filePath, fileName);
      const file = this.get(filePath);
      if (file) return { data: file.data, stat: null, code };
      if (root) return status(code);
    } else {
      const folder = requestPath.endsWith('/');
      if (folder && !isParent) {
        filePath = path.posix.join(requestPath, 'index.html');
      }
      let file = this.get(filePath);
      if (file) return { data: file.data, stat: file.stat, code: 200 };
      filePath = path.posix.join(requestPath, '.virtual.html');
      file = this.get(filePath);
      if (file) return { data: file.data, stat: file.stat, code: -1 };
      if (root) return this.find(filePath, 404, true, depth + 1);
    }
    filePath = path.dirname(requestPath);
    if (filePath !== '/') filePath += '/';
    return this.find(filePath, code, true, depth + 1);
  }

  // The decoded path is looked up in memory, then on the disk inside the
  // place. Ranges are cut from the cached file or read from the disk
  async serve(url, req, res) {
    const filePath = decodePath(url);
    if (filePath === '') {
      return void this.write(req, res, status(400).data, 400);
    }
    const file = this.find(filePath);
    if (file.code === -1) {
      return void this.write(req, res, file.data, 200, 'html');
    }
    const isFolder = filePath.endsWith('/');
    const relPath = isFolder ? `${filePath}index.html` : filePath;
    const absPath = path.join(this.path, relPath);
    const isCached = file.code === 200;
    const stat = isCached ? file.stat : await statInside(this.path, absPath);
    if (!stat) return void this.write(req, res, file.data, 404);
    const ext = metautil.fileExt(filePath);
    const cached = isCached ? file.data : null;
    const { size } = stat;
    const range = metautil.parseRange(req.headers.range);
    if (Object.keys(range).length === 0) {
      const whole = { start: 0, end: size - 1, size };
      const data = cached ?? createReadStream(absPath);
      return void this.write(req, res, data, 200, ext, whole);
    }
    const part = resolveRange(range, size);
    if (!part) {
      const page = this.find(filePath, 416);
      return void this.write(req, res, page.data, 416, ext);
    }
    const data = readPart(cached, absPath, part);
    this.write(req, res, data, 206, ext, part);
  }

  // A part of a file, the whole file included, can be asked by ranges
  write(req, res, data, code, ext = 'html', part = null) {
    const isContent = code === 200 || code === 206;
    const mimeType = (isContent && MIME_TYPES[ext]) || MIME_TYPES.html;
    const headers = { 'Content-Type': mimeType };
    if (part) {
      headers['Accept-Ranges'] = 'bytes';
      headers['Content-Length'] = part.end - part.start + 1;
    }
    if (code === 206) {
      const { start, end, size } = part;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    const { console } = this.application;
    if (data instanceof Readable) {
      res.writeHead(code, headers);
      pipeline(data, res, (error) => {
        if (!error || error.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
        console.error(error.stack);
      });
    } else {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      headers['Content-Length'] = buf.length;
      res.writeHead(code, headers);
      res.end(buf);
    }
    const { socket, url, method } = req;
    const ip = socket.remoteAddress;
    console.debug(`${ip}\t${method}\t${url}\t${code}`);
  }
}

module.exports = { Static };

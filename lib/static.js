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

const COMPRESSORS = {
  gzip: node.zlib.createGzip,
  deflate: node.zlib.createDeflate,
  br: node.zlib.createBrotliCompress,
  zstd: node.zlib.createZstdCompress,
};

class Static extends Place {
  files = new Map();
  ext = null;
  compressorFactory = null;
  compressType = 'none';
  maxFileSize = -1;

  constructor(name, application, options = {}) {
    super(name, application);
    const { compressType } = options;
    this.ext = options.ext ?? null;
    if (compressType) {
      const compressor = COMPRESSORS[compressType];
      if (!compressor) {
        throw new Error(`Unsupported compression type ${compressType}`);
      }
      this.compressType = compressType;
      this.compressorFactory = compressor;
    }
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

  compress(filePath) {
    const compressor = this.compressorFactory();
    const fileStream = createReadStream(filePath);
    fileStream.pipe(compressor);
    return node.streamConsumers.buffer(compressor);
  }

  async change(filePath) {
    if (this.maxFileSize === -1) {
      const configured = this.application.config?.cache?.maxFileSize;
      const size = configured || MAX_FILE_SIZE;
      this.maxFileSize = metautil.sizeToBytes(size);
    }
    const ext = metautil.fileExt(filePath);
    if (this.ext && !this.ext.includes(ext)) return;
    try {
      const stat = await fsp.stat(filePath);
      const key = this.getKey(filePath);
      // Pages like .404.html and .virtual.html are answered from memory only
      const isPage = path.basename(filePath).startsWith('.');
      let data = null;
      if (isPage || stat.size <= this.maxFileSize) {
        if (this.compressorFactory) {
          data = await this.compress(filePath);
          stat.size = data.length;
        } else {
          data = await fsp.readFile(filePath);
        }
      }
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

  async serve(url, req, res) {
    const parts = metautil.split(url, '?');
    const filePath = parts[0];
    const fileExt = metautil.fileExt(filePath);
    let file = this.find(filePath);
    if (file.data && file.stat) {
      if (file.code === -1) {
        return void this.write(req, res, file.data, 200, 'html');
      }
      return void this.write(req, res, file.data, file.code, fileExt);
    }
    const isFolder = filePath.endsWith('/');
    const relPath = isFolder ? `${filePath}index.html` : filePath;
    const absPath = path.join(this.path, relPath);
    if (absPath.startsWith(this.path + path.sep)) {
      let stat = file.stat;
      if (!stat) stat = await fsp.stat(absPath).catch(() => null);
      if (stat && stat.isFile()) {
        const { size } = stat;
        const range = metautil.parseRange(req.headers.range);
        const isPartial = Object.keys(range).length > 0;
        const options = isPartial ? resolveRange(range, size) : { size };
        if (!options) {
          file = this.find(filePath, 416);
          return void this.write(req, res, file.data, 416, fileExt);
        }
        const code = isPartial ? 206 : 200;
        const readable = createReadStream(absPath, options);
        return void this.write(req, res, readable, code, fileExt, options);
      }
    }
    this.write(req, res, file.data, 404);
  }

  write(req, res, data, code, ext = 'html', options = {}) {
    const isContent = code === 200 || code === 206;
    const mimeType = (isContent && MIME_TYPES[ext]) || MIME_TYPES.html;
    const headers = { 'Content-Type': mimeType };
    if (code === 206) {
      const { start, end, size = '*' } = options;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      headers['Accept-Ranges'] = 'bytes';
      headers['Content-Length'] = end - start + 1;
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

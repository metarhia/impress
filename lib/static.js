'use strict';

const utils = require('metautil');
const { parseRange, resolveRange, toLogLine, errorToLog } = utils;

const { node, metarhia } = require('./deps.js');
const { Place } = require('./place.js');
const { path, stream, http, fsp, fs } = node;
const { STATUS_CODES } = http;
const { metautil } = metarhia;
const { Readable } = stream;
const { pipeline } = stream.promises;
const { createReadStream } = fs;

const MAX_FILE_SIZE = '10 mb';
const MAX_FIND_DEPTH = 64;
// Characters of a URL in the log
const MAX_URL_TEXT = 1000;
const PARALLEL_READS = 8;
// Browsers wait for each reply of HTTP/1 before they ask again
const MAX_PIPELINED = 16;
// A connection of HTTP/1 or a stream of HTTP/2 that takes none of its
// replies for so long is ended, as a proxy does by its send timeout. Node.js
// looks twice at one that was sending, so the end comes within the double
const SEND_TIMEOUT_MS = 30000;
const SAFE_METHODS = ['GET', 'HEAD'];
const EMPTY = Buffer.alloc(0);
// The client has left during its download or before it
const GONE_CODES = ['ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_UNABLE_TO_PIPE'];

// Pages that find answers with
const PAGE = /^\.(\d{3}|virtual)\.html$/;
// The directory of public files with names given by standards
const PUBLIC_DIR = '.well-known';

const MIME_TYPES = {
  bin: 'application/octet-stream',
  htm: 'text/html',
  html: 'text/html',
  shtml: 'text/html',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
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
  jpeg: 'image/jpeg',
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
  ogg: 'audio/ogg',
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

const typeOf = (ext) =>
  Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext] : MIME_TYPES.bin;

// Files whose name or directory begins with a dot, by the path in the place.
// Everybody gets the pages anyway
const isHidden = (relative) => {
  const names = relative.split(path.sep);
  if (PAGE.test(names.at(-1))) names.pop();
  const from = names[0] === PUBLIC_DIR ? 1 : 0;
  return names.slice(from).some((name) => name.startsWith('.'));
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

// The path of a request URL, empty when its encoding is broken
const decodePath = (url) => {
  const pathname = metautil.split(url, '?')[0];
  try {
    return decodeURIComponent(pathname);
  } catch {
    return '';
  }
};

// The real path of anything inside the root, empty for the rest. Links count
// by what they lead to, so a link inside the directory never opens a file
// outside of it. The root may be a link.
const realInside = async (root, absPath) => {
  if (!absPath.startsWith(root + path.sep)) return '';
  try {
    // Most requests for a missing file end here
    const realPath = await fsp.realpath(absPath);
    const realRoot = await fsp.realpath(root);
    return realPath.startsWith(realRoot + path.sep) ? realPath : '';
  } catch {
    // A missing file is as good as none
    return '';
  }
};

// The real path and stat of a regular file inside the root, null for
// anything else
const findInside = async (root, absPath) => {
  const realPath = await realInside(root, absPath);
  if (!realPath) return null;
  const stat = await fsp.stat(realPath).catch(() => null);
  return stat?.isFile() ? { realPath, stat } : null;
};

// Never more bytes than Content-Length tells, whatever the file becomes
const readPart = (cached, absPath, part) => {
  const { start, end } = part;
  if (cached) return cached.subarray(start, end + 1);
  if (end < start) return EMPTY;
  return createReadStream(absPath, { start, end });
};

// A file can be cut while it is read. The client would take the next reply of
// the connection for the missing bytes, so then the reply does not end
const send = async (data, res, length) => {
  try {
    await pipeline(data, res, { end: false });
  } finally {
    // If the pipeline can not start, it leaves the file open and its errors
    // without a listener
    data.on('error', () => {});
    data.destroy();
  }
  // A client of HTTP/2 has cancelled its download
  if (!data.readableEnded) return;
  if (data.bytesRead < length) throw new Error(`${data.path} was cut`);
  res.end();
};

// Node.js closes the stream of a reply that a client of HTTP/2 resets without
// an error, but does not destroy it while the reply waits to be sent
const endWithStream = ({ stream: h2 }) => {
  h2?.once('end', () => {
    if (h2.closed) h2.destroy();
  });
};

// Files that are sent over each HTTP/1 connection
const CONNECTION_FILES = new WeakMap();

// After CONNECT or an upgrade Node.js tells only the reply whose turn it is
// that the connection has ended. The others would keep their files open
const endWithSocket = (file, socket) => {
  if (socket.destroyed) return void file.destroy();
  const files = CONNECTION_FILES.get(socket) ?? new Set();
  if (!CONNECTION_FILES.has(socket)) {
    CONNECTION_FILES.set(socket, files);
    socket.once('close', () => {
      for (const item of files) item.destroy();
    });
  }
  files.add(file);
  file.once('close', () => files.delete(file));
};

// Requests of each HTTP/1 connection that have no whole reply yet
const PIPELINES = new WeakMap();

// A waiting reply can hold an open file, so a connection has only a few.
// One over the limit is not counted and gives false
const enterPipeline = ({ socket }, res, limit) => {
  const count = PIPELINES.get(socket) ?? 0;
  if (count >= limit) return false;
  PIPELINES.set(socket, count + 1);
  // It comes when the reply is sent and when the connection ends
  res.once('close', () => {
    PIPELINES.set(socket, PIPELINES.get(socket) - 1);
  });
  return true;
};

class Static extends Place {
  // Files over maxFileSize bytes are read from the disk for each request.
  // The default -1 takes cache.maxFileSize at the first file
  constructor(name, application, options = {}) {
    super(name, application);
    this.files = new Map();
    this.parallel = PARALLEL_READS;
    this.maxFileSize = options.maxFileSize ?? -1;
    this.maxPipelined = options.maxPipelined ?? MAX_PIPELINED;
    // Zero switches it off
    this.sendTimeout = options.sendTimeout ?? SEND_TIMEOUT_MS;
    // Files read by the application itself may be links to any place
    this.isServed = options.isServed ?? true;
  }

  get(key) {
    return this.files.get(key);
  }

  getKey(filePath) {
    const key = filePath.substring(this.path.length);
    return metautil.replace(key, path.sep, '/');
  }

  remove(filePath) {
    const key = this.getKey(filePath);
    if (this.files.delete(key)) return;
    // Moving a directory away reports the directory without its files
    const prefix = `${key}/`;
    for (const name of this.files.keys()) {
      if (name.startsWith(prefix)) this.files.delete(name);
    }
  }

  async read(filePath) {
    if (this.maxFileSize === -1) {
      const configured = this.application.config?.cache?.maxFileSize;
      const size = configured || MAX_FILE_SIZE;
      this.maxFileSize = metautil.sizeToBytes(size);
    }
    if (this.isServed && isHidden(this.relative(filePath))) return null;
    const stat = await fsp.stat(filePath);
    // A link to a directory
    if (!stat.isFile()) return null;
    if (this.isServed) {
      const realPath = await realInside(this.path, filePath);
      if (!realPath) {
        throw new Error(`${filePath} leads outside of ${this.path}`);
      }
    }
    // Pages like .404.html and .virtual.html are answered from memory only
    const isPage = PAGE.test(path.basename(filePath));
    const isCached = isPage || stat.size <= this.maxFileSize;
    const data = isCached ? await fsp.readFile(filePath) : null;
    return { data, stat };
  }

  install(filePath, file) {
    this.files.set(this.getKey(filePath), file);
  }

  refuse(filePath) {
    this.remove(filePath);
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

  // Streams of HTTP/2 are limited by the Listener of Metacom. One chunk of
  // HTTP/1 can hold many requests, the first over the limit ends them all.
  // A reply that nobody takes would wait for ever with its file open: the
  // HTTP server destroys a socket after its timeout, a stream is reset here
  admit(req, res, source) {
    if (req.stream) {
      endWithStream(req);
      req.stream.setTimeout(this.sendTimeout, () => res.destroy());
      return true;
    }
    const { socket } = req;
    if (socket.destroyed) return false;
    if (enterPipeline(req, res, this.maxPipelined)) {
      socket.setTimeout(this.sendTimeout);
      return true;
    }
    const text = `More than ${this.maxPipelined} files asked at once`;
    this.application.console.error(`${source}\t${text}`);
    socket.destroy();
    return false;
  }

  // The decoded path is looked up in memory, then on the disk inside the
  // place. Ranges are cut from the cached file or read from the disk
  async serve(url, req, res, source = req.socket.remoteAddress) {
    if (!this.admit(req, res, source)) return;
    const write = (data, code, ext, part) => {
      this.write(req, res, data, code, ext, part, source);
    };
    const answer = (page) => write(page.data, page.code);
    const { method } = req;
    if (!SAFE_METHODS.includes(method)) {
      res.setHeader('Allow', SAFE_METHODS.join(', '));
      return void answer(status(405));
    }
    const isHead = method === 'HEAD';
    const filePath = decodePath(url);
    if (filePath === '') return void answer(status(400));
    const file = this.find(filePath);
    if (file.code === -1) return void write(file.data, 200);
    const isFolder = filePath.endsWith('/');
    const relPath = isFolder ? `${filePath}index.html` : filePath;
    const absPath = path.join(this.path, relPath);
    if (isHidden(path.relative(this.path, absPath))) {
      return void answer(this.find(filePath, 404));
    }
    // A listed file without data can have changed since it was listed
    const isListed = file.code === 200;
    const cached = isListed ? file.data : null;
    const found = cached
      ? { realPath: absPath, stat: file.stat }
      : await findInside(this.path, absPath);
    // A missing file gets the nearest page, like a hidden one
    if (!found) return void answer(this.find(filePath, 404));
    const ext = metautil.fileExt(relPath);
    const { realPath, stat } = found;
    const { size } = stat;
    // Ranges are defined for GET only
    const range = isHead ? {} : parseRange(req.headers.range);
    if (Object.keys(range).length === 0) {
      const whole = { start: 0, end: size - 1, size };
      const data = isHead ? null : readPart(cached, realPath, whole);
      return void write(data, 200, ext, whole);
    }
    const positions = resolveRange(range, size);
    if (!positions) return void answer(this.find(filePath, 416));
    const part = { ...positions, size };
    const data = readPart(cached, realPath, part);
    write(data, 206, ext, part);
  }

  // A part of a file, the whole file included, can be asked by ranges.
  // The data is null in a reply to HEAD, which has the headers only
  write(req, res, data, code, ext = 'html', part = null, source) {
    const isContent = code === 200 || code === 206;
    const headers = {
      'Content-Type': isContent ? typeOf(ext) : MIME_TYPES.html,
      'X-Content-Type-Options': 'nosniff',
    };
    if (part) {
      headers['Accept-Ranges'] = 'bytes';
      headers['Content-Length'] = part.end - part.start + 1;
    }
    if (code === 206) {
      const { start, end, size } = part;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    const { console } = this.application;
    const isStream = data instanceof Readable;
    // The file can have changed after its size was read
    if (data && !isStream) headers['Content-Length'] = data.length;
    res.writeHead(code, headers);
    if (isStream) {
      send(data, res, headers['Content-Length']).catch((error) => {
        // HTTP/2 tells the client by the error. The socket of HTTP/1 would log
        // it again. A reply that waits for others has no socket of its own yet
        if (req.stream) res.destroy(error);
        else req.socket.destroy();
        if (GONE_CODES.includes(error.code)) return;
        console.error(errorToLog(error));
      });
      // Only a request of HTTP/2 has a stream, it closes the file by itself.
      // The version is what the client writes, also over HTTP/1
      if (!req.stream) endWithSocket(data, req.socket);
    } else {
      res.end(data);
    }
    const ip = source ?? req.socket.remoteAddress;
    const method = toLogLine(req.method);
    const url = toLogLine(req.url, MAX_URL_TEXT);
    console.debug(`${ip}\t${method}\t${url}\t${code}`);
  }
}

module.exports = { Static };

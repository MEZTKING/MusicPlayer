#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT_ERROR = 'The port must be a number from 0 to 65535, for example --port 4173.';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.m3u': 'audio/x-mpegurl'
};

function portNumber(value) {
  const text = String(value === undefined ? '' : value);
  if (!/^\d+$/.test(text)) throw new Error(PORT_ERROR);
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(PORT_ERROR);
  return port;
}

function parseArgs(argv) {
  const result = { port: 4173, host: '127.0.0.1', strictPort: false, check: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--port') {
      result.port = portNumber(args[++index]);
    } else if (arg.startsWith('--port=')) {
      result.port = portNumber(arg.slice(7));
    } else if (arg === '--host') {
      if (args[index + 1] !== undefined) result.host = String(args[++index]);
    } else if (arg.startsWith('--host=')) {
      result.host = arg.slice(7);
    } else if (arg === '--strictPort') {
      result.strictPort = true;
    } else if (arg === '--check') {
      result.check = true;
    }
  }
  return result;
}

function plain(response, status, message, head) {
  const body = Buffer.from(message);
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length
  });
  response.end(head ? undefined : body);
}

function requestPath(rawUrl) {
  const withoutQuery = String(rawUrl || '/').split(/[?#]/, 1)[0];
  try {
    return decodeURIComponent(withoutQuery);
  } catch (error) {
    return null;
  }
}

function shownRequestPath(value) {
  return value || '/';
}

function createPreviewServer(options) {
  const root = path.resolve(options && options.root ? options.root : ROOT);
  return http.createServer((request, response) => {
    const head = request.method === 'HEAD';
    if (request.method !== 'GET' && !head) {
      plain(response, 405, 'Only GET and HEAD are allowed.', false);
      return;
    }

    const decoded = requestPath(request.url);
    if (decoded === null) {
      plain(response, 400, 'Bad address.', head);
      return;
    }
    const parts = decoded.replace(/\\/g, '/').split('/').filter(Boolean);
    const address = () => {
      const current = serverAddress(response.socket && response.socket.server);
      return 'http://' + current.host + ':' + current.port + '/';
    };
    const notFound = () => plain(
      response,
      404,
      'Not found: ' + shownRequestPath(decoded) + '. Check the address, or open ' + address() + '.',
      head
    );
    if (parts.some((part) => part.startsWith('.'))) {
      notFound();
      return;
    }

    let relative = parts.join(path.sep);
    if (decoded === '/' || decoded.endsWith('/')) relative = path.join(relative, 'index.html');
    const file = path.resolve(root, relative);
    if (file !== root && !file.startsWith(root + path.sep)) {
      notFound();
      return;
    }

    fs.stat(file, (error, stats) => {
      if (error || !stats.isFile()) {
        notFound();
        return;
      }
      response.writeHead(200, {
        'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': stats.size
      });
      if (head) {
        response.end();
        return;
      }
      const stream = fs.createReadStream(file);
      stream.on('error', () => response.destroy());
      stream.pipe(response);
    });
  });
}

function serverAddress(server) {
  const address = server && server.address();
  if (!address || typeof address === 'string') return { host: '127.0.0.1', port: 4173 };
  const host = address.address === '::' ? '127.0.0.1' : address.address;
  return { host, port: address.port };
}

function checkedFiles() {
  return [
    'index.html',
    'design/tokens.css',
    'css/styles.css',
    'js/player-core.js',
    'js/app.js',
    'fonts/fraunces-latin-italic.woff2',
    'fonts/fraunces-latin.woff2',
    'fonts/instrument-sans-latin.woff2'
  ];
}

function check(root) {
  const files = checkedFiles();
  for (const rel of files) {
    if (!fs.existsSync(path.join(root, ...rel.split('/')))) {
      console.error('Missing ' + rel + '. Restore it from the repository, then run npm run build again.');
      return 1;
    }
  }
  console.log('Nothing to build: the player is plain files. Checked ' + files.length + ' files.');
  return 0;
}

function busyMessage(port) {
  return 'Port ' + port + ' is already in use. Close the other program, or choose another port with --port.';
}

function start(options) {
  let port = options.port;
  let attempts = 0;
  const server = createPreviewServer({ root: ROOT });
  const listen = () => server.listen(port, options.host);
  server.on('listening', () => {
    const active = serverAddress(server);
    console.log('Serving ' + ROOT + ' at http://' + options.host + ':' + active.port + '/');
  });
  server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE') {
      if (!options.strictPort && attempts < 9 && port < 65535) {
        attempts += 1;
        port += 1;
        setImmediate(listen);
        return;
      }
      console.error(busyMessage(port));
      process.exitCode = 1;
      return;
    }
    console.error(error && error.message ? error.message : error);
    process.exitCode = 1;
  });
  listen();
  return server;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (options.check) return check(ROOT);
  start(options);
  return null;
}

if (require.main === module) {
  const code = main(process.argv.slice(2));
  if (code !== null) process.exitCode = code;
}

module.exports = { PORT_ERROR, TYPES, check, createPreviewServer, parseArgs, requestPath, serverAddress };

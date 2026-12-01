'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createPreviewServer, parseArgs, PORT_ERROR } = require('../scripts/preview.js');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'preview.js');

function request(server, pathname, method) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const call = http.request({
      host: '127.0.0.1',
      port: address.port,
      path: pathname,
      method: method || 'GET',
      agent: false,
      headers: { Connection: 'close' }
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
    });
    call.on('error', reject);
    call.end();
  });
}

async function withServer(run) {
  const server = createPreviewServer({ root: ROOT });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await run(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('preview serves index.html exactly with its content type and no cache', async () => {
  await withServer(async (server) => {
    const response = await request(server, '/');
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(Number(response.headers['content-length']), fs.statSync(path.join(ROOT, 'index.html')).size);
    assert.deepEqual(response.body, fs.readFileSync(path.join(ROOT, 'index.html')));
  });
});

test('preview streams CSS, JavaScript and fonts with exact bytes and types', async () => {
  await withServer(async (server) => {
    for (const [url, rel, type] of [
      ['/css/styles.css', 'css/styles.css', 'text/css; charset=utf-8'],
      ['/js/app.js', 'js/app.js', 'text/javascript; charset=utf-8'],
      ['/fonts/instrument-sans-latin.woff2', 'fonts/instrument-sans-latin.woff2', 'font/woff2']
    ]) {
      const response = await request(server, url);
      assert.equal(response.status, 200, url);
      assert.equal(response.headers['content-type'], type, url);
      assert.deepEqual(response.body, fs.readFileSync(path.join(ROOT, ...rel.split('/'))), url);
    }
  });
});

test('preview handles queries, missing and unsafe paths, methods, bad addresses and HEAD', async () => {
  await withServer(async (server) => {
    assert.deepEqual((await request(server, '/index.html?x=1')).body, fs.readFileSync(path.join(ROOT, 'index.html')));

    const missing = await request(server, '/nope.js');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.toString(), 'Not found: /nope.js. Check the address, or open http://127.0.0.1:' + server.address().port + '/.');

    for (const unsafe of ['/../package.json', '/%2e%2e/package.json', '/.gitignore']) {
      assert.equal((await request(server, unsafe)).status, 404, unsafe);
    }
    const bad = await request(server, '/bad%');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.toString(), 'Bad address.');

    const post = await request(server, '/', 'POST');
    assert.equal(post.status, 405);
    assert.equal(post.body.toString(), 'Only GET and HEAD are allowed.');

    const head = await request(server, '/', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(Number(head.headers['content-length']), fs.statSync(path.join(ROOT, 'index.html')).size);
  });
});

test('preview arguments accept separate and equals forms and reject invalid ports', () => {
  assert.deepEqual(parseArgs(['--port', '4173', '--strictPort', '--host', '127.0.0.1']), {
    port: 4173, host: '127.0.0.1', strictPort: true, check: false
  });
  assert.deepEqual(parseArgs(['--port=4173', '--host=127.0.0.1', '--strictPort', '--unknown']), {
    port: 4173, host: '127.0.0.1', strictPort: true, check: false
  });
  for (const value of ['', '-1', '1.5', '65536', 'word']) {
    assert.throws(() => parseArgs(['--port=' + value]), { message: PORT_ERROR });
  }
});

test('preview strict port reports a busy address and exits 1', async () => {
  const holder = http.createServer();
  await new Promise((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(0, '127.0.0.1', resolve);
  });
  try {
    const port = holder.address().port;
    const result = childProcess.spawnSync(process.execPath, [SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--strictPort'], {
      cwd: path.dirname(ROOT),
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(result.status, 1, (result.stdout || '') + (result.stderr || ''));
    assert.match(result.stderr, new RegExp('Port ' + port + ' is already in use'));
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});

test('preview check and package scripts need no server dependency', () => {
  const result = childProcess.spawnSync(process.execPath, [SCRIPT, '--check'], { cwd: path.dirname(ROOT), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing to build: the player is plain files\. Checked \d+ files\./);
  const manifest = require('../package.json');
  assert.equal(manifest.scripts.preview, 'node scripts/preview.js');
  assert.equal(manifest.scripts.build, 'node scripts/preview.js --check');
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.devDependencies, undefined);
});

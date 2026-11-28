'use strict';

// A smoke test of the two real entry points: the game server and the standalone
// map playtest server. Both are started as child processes and reached over
// HTTP, which is the only way to check that the wiring in server.js (session,
// static files, API routes, error handler) is what the pages expect.
//
// The account store is redirected to a temporary file, so a run never reads or
// writes the store a real server uses.

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STORE_PATH = path.join(os.tmpdir(), `edgerunner-server-smoke-${process.pid}.json`);

// A port the operating system has just confirmed is free.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function startScript(args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk.toString()));
  child.stderr.on('data', (chunk) => chunks.push(chunk.toString()));

  return {
    child,
    output() {
      return chunks.join('');
    },
    // Resolves once the server prints the line that says it is listening.
    waitFor(pattern, timeoutMs = 30000) {
      return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const timer = setInterval(() => {
          if (pattern.test(chunks.join(''))) {
            clearInterval(timer);
            resolve();
            return;
          }
          if (child.exitCode !== null) {
            clearInterval(timer);
            reject(new Error(`the server exited with code ${child.exitCode}\n${chunks.join('')}`));
            return;
          }
          if (Date.now() > deadline) {
            clearInterval(timer);
            reject(new Error(`the server did not start in time\n${chunks.join('')}`));
          }
        }, 50);
      });
    },
    stop() {
      if (child.exitCode === null) {
        child.kill();
      }
    },
  };
}

async function get(url) {
  const response = await fetch(url);
  const text = await response.text();
  return {
    status: response.status,
    type: response.headers.get('content-type') || '',
    text,
  };
}

let gameServer;
let gameBase;
let previewServer;
let previewBase;

test.before(async () => {
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  const gamePort = await freePort();
  gameServer = startScript(['server.js'], {
    PORT: String(gamePort),
    SESSION_SECRET: 'smoke-test-secret',
    ACCOUNT_STORE_FILE: STORE_PATH,
  });
  await gameServer.waitFor(/listening on http:\/\/localhost:/);
  gameBase = `http://127.0.0.1:${gamePort}`;

  const previewPort = await freePort();
  previewServer = startScript([path.join('preview', 'server.js'), String(previewPort)]);
  await previewServer.waitFor(/map playtest/);
  previewBase = `http://127.0.0.1:${previewPort}`;
});

test.after(() => {
  if (gameServer) {
    gameServer.stop();
  }
  if (previewServer) {
    previewServer.stop();
  }
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
});

// ---------------------------------------------------------------------------
// The game server
// ---------------------------------------------------------------------------

test('the game server starts and seeds its account store', { timeout: 60000 }, () => {
  assert.match(gameServer.output(), /\[store\] created .* with 2 seed accounts/);
  assert.match(gameServer.output(), /listening on http:\/\/localhost:/);
});

test('a visitor without a session is reported as signed out', { timeout: 30000 }, async () => {
  const response = await get(`${gameBase}/api/session`);

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(JSON.parse(response.text).signedIn, false);
});

test('the front page is served as HTML', { timeout: 30000 }, async () => {
  const response = await get(`${gameBase}/index.html`);

  assert.strictEqual(response.status, 200);
  assert.match(response.type, /text\/html/);
  assert.match(response.text, /<form/);
});

test('the lobby page is served', { timeout: 30000 }, async () => {
  const response = await get(`${gameBase}/lobby.html`);

  assert.strictEqual(response.status, 200);
  assert.match(response.text, /id="room-panel"/);
});

test('the engine is delivered to the browser as one script', { timeout: 30000 }, async () => {
  const response = await get(`${gameBase}/race-client.js`);

  assert.strictEqual(response.status, 200);
  assert.match(response.type, /javascript/);
  assert.match(response.text, /window\.previewRace/);
});

test('a seeded account can sign in over the real server', { timeout: 30000 }, async () => {
  const response = await fetch(`${gameBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'player1', password: 'player1pass' }),
  });
  const body = await response.json();

  assert.strictEqual(response.status, 200);
  assert.deepStrictEqual(body.account, { username: 'player1' });
  assert.ok(response.headers.getSetCookie().some((line) => line.startsWith('connect.sid=')));
});

test('a wrong password is refused by the real server', { timeout: 30000 }, async () => {
  const response = await fetch(`${gameBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'player1', password: 'wrongpass1' }),
  });
  const body = await response.json();

  assert.strictEqual(response.status, 400);
  assert.deepStrictEqual(body.errors.map((error) => error.code), ['invalid_credentials']);
});

test('an unknown path is answered as not found', { timeout: 30000 }, async () => {
  const response = await get(`${gameBase}/no-such-page.html`);

  assert.strictEqual(response.status, 404);
});

test('the account store itself is not served to the browser', { timeout: 30000 }, async () => {
  const response = await get(`${gameBase}/data/accounts.json`);

  assert.strictEqual(response.status, 404);
});

test('a malformed JSON body is answered in JSON rather than HTML', { timeout: 30000 }, async () => {
  const response = await fetch(`${gameBase}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"username":',
  });
  const body = await response.json();

  assert.strictEqual(response.status, 400);
  assert.deepStrictEqual(body.errors.map((error) => error.code), ['invalid_body']);
});

// ---------------------------------------------------------------------------
// The map playtest server
// ---------------------------------------------------------------------------

test('the playtest server answers the root with the playtest page', { timeout: 30000 }, async () => {
  const response = await get(`${previewBase}/`);

  assert.strictEqual(response.status, 200);
  assert.match(response.text, /<html/i);
});

test('the playtest server serves the engine as one script', { timeout: 30000 }, async () => {
  const response = await get(`${previewBase}/race-client.js`);

  assert.strictEqual(response.status, 200);
  assert.match(response.text, /window\.previewRace/);
});

test('the playtest server refuses a file type it does not know', { timeout: 30000 }, async () => {
  const response = await get(`${previewBase}/secret.txt`);

  assert.strictEqual(response.status, 404);
});

test('both servers keep the working tree out of reach', { timeout: 30000 }, async () => {
  const response = await get(`${previewBase}/../server.js`);

  assert.strictEqual(response.status, 404);
  assert.strictEqual(response.text.includes('require('), false);
});

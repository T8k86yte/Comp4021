'use strict';

// What the account routes do when the session store itself fails. A player must
// be told the request failed, in the same JSON shape every other refusal uses,
// instead of receiving an empty reply or a stack trace.
//
// The failure is injected per request through a header, so the ordinary paths
// stay untouched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const express = require('express');
const session = require('express-session');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-auth-faults-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const accountStore = require('../lib/accountStore');
const { enforceSingleSession } = require('../lib/sessionGuard');
const authRoutes = require('./auth');

const FAULT_HEADER = 'x-test-fault';

let server;
let base;

function buildApp() {
  const app = express();

  app.use(session({
    secret: 'fault-test-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax' },
  }));
  app.use(enforceSingleSession);
  // Injects a failure into the one session call the request is meant to hit.
  app.use((request, response, next) => {
    const fault = request.headers[FAULT_HEADER];
    if (fault === 'session-store-down') {
      request.session.regenerate = (callback) => callback(new Error('session store is down'));
      request.session.destroy = (callback) => callback(new Error('session store is down'));
    }
    next();
  });
  app.use(express.json());
  app.use('/api', authRoutes);
  // eslint-disable-next-line no-unused-vars
  app.use((error, request, response, next) => {
    const status = Number(error.status || error.statusCode) || 500;
    return response.status(status).json({
      ok: false,
      errors: [{
        field: null,
        code: 'server_error',
        message: 'The server could not handle the request.',
      }],
    });
  });

  return app;
}

async function call(method, route, { body, cookie, fault } = {}) {
  const headers = {};
  if (cookie) {
    headers.cookie = cookie;
  }
  if (fault) {
    headers[FAULT_HEADER] = fault;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  const response = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (error) {
    json = null;
  }
  const lines = response.headers.getSetCookie();
  const found = lines.find((line) => line.startsWith('connect.sid='));

  return {
    status: response.status,
    json,
    text,
    cookie: found ? found.split(';')[0] : null,
  };
}

test.before(async () => {
  const app = buildApp();
  const listener = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  server = listener;
  base = `http://127.0.0.1:${listener.address().port}`;
});

test.beforeEach(async () => {
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  await accountStore.init();
});

test.after(() => {
  server.close();
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  delete process.env.ACCOUNT_STORE_FILE;
});

test('a registration whose session cannot start is reported as a server error', async () => {
  const result = await call('POST', '/api/register', {
    fault: 'session-store-down',
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 500);
  assert.strictEqual(result.json.ok, false);
  assert.deepStrictEqual(result.json.errors.map((error) => error.code), ['server_error']);
  assert.strictEqual(result.cookie, null);
});

test('the account is already written when the session fails, so it can sign in later', async () => {
  await call('POST', '/api/register', {
    fault: 'session-store-down',
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.ok(accountStore.findByUsername('newcomer'));

  const signIn = await call('POST', '/api/login', {
    body: { username: 'newcomer', password: 'abc12345' },
  });
  assert.strictEqual(signIn.status, 200);
});

test('a sign in whose session cannot start is reported as a server error', async () => {
  const result = await call('POST', '/api/login', {
    fault: 'session-store-down',
    body: { username: 'player1', password: 'player1pass' },
  });

  assert.strictEqual(result.status, 500);
  assert.deepStrictEqual(result.json.errors.map((error) => error.code), ['server_error']);
  assert.strictEqual(result.cookie, null);
});

test('a sign in that fails leaves the store without a session identifier', async () => {
  await call('POST', '/api/login', {
    fault: 'session-store-down',
    body: { username: 'player1', password: 'player1pass' },
  });

  const recorded = accountStore.findByUsername('player1');
  assert.strictEqual(recorded.sessionId, null);
});

test('a sign out whose session cannot be destroyed is reported as a server error', async () => {
  const signIn = await call('POST', '/api/login', {
    body: { username: 'player1', password: 'player1pass' },
  });
  assert.strictEqual(signIn.status, 200);

  const result = await call('POST', '/api/logout', {
    cookie: signIn.cookie,
    fault: 'session-store-down',
  });

  assert.strictEqual(result.status, 500);
  assert.deepStrictEqual(result.json.errors.map((error) => error.code), ['server_error']);
});

test('the ordinary paths are unaffected while no fault is injected', async () => {
  const signIn = await call('POST', '/api/login', {
    body: { username: 'player1', password: 'player1pass' },
  });
  assert.strictEqual(signIn.status, 200);

  const signOut = await call('POST', '/api/logout', { cookie: signIn.cookie });
  assert.strictEqual(signOut.status, 200);
  assert.strictEqual(signOut.json.signedIn, false);
});

'use strict';

// HTTP layer for UC-01 (register), UC-02 (sign in) and UC-03 (sign out).
//
// The routes are mounted on a throwaway Express application that mirrors the
// middleware order in server.js, and are exercised over real HTTP on an
// ephemeral port with the fetch client that ships with Node. Cookies are carried
// by hand, because the point of most of these tests is which cookie still works.
//
// The account store is redirected to a temporary file, so a test run never reads
// or writes the store a real server uses.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const express = require('express');
const session = require('express-session');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-auth-routes-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const accountStore = require('../lib/accountStore');
const { enforceSingleSession } = require('../lib/sessionGuard');
const rooms = require('../lib/rooms');
const authRoutes = require('./auth');

// The lifetime UC-02 asks for: seven days.
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

let server;
let base;

function buildApp() {
  const app = express();

  app.use(session({
    secret: 'test-only-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: SEVEN_DAYS_MS,
    },
  }));
  app.use(enforceSingleSession);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use('/api', authRoutes);

  // The same JSON error shape server.js uses, so a failed request never falls
  // back to the HTML error page.
  // eslint-disable-next-line no-unused-vars
  app.use((error, request, response, next) => {
    const status = Number(error.status || error.statusCode) || 500;
    if (status < 500) {
      return response.status(status).json({
        ok: false,
        errors: [{ field: null, code: 'invalid_body', message: 'The request body could not be read.' }],
      });
    }
    return response.status(500).json({
      ok: false,
      errors: [{ field: null, code: 'server_error', message: 'The server could not handle the request.' }],
    });
  });

  return app;
}

async function listen(app) {
  const started = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = started.address();
  return { listener: started, base: `http://127.0.0.1:${address.port}` };
}

// The session cookie out of a response, without its attributes.
function sessionCookie(response) {
  const lines = response.headers.getSetCookie();
  const found = lines.find((line) => line.startsWith('connect.sid='));
  return found ? found.split(';')[0] : null;
}

function setCookieLines(response) {
  return response.headers.getSetCookie();
}

async function call(method, route, options = {}) {
  const headers = {};
  let body;

  if (options.cookie) {
    headers.cookie = options.cookie;
  }
  if (options.raw !== undefined) {
    // Sent as it is, so a malformed body reaches the parser unchanged.
    headers['content-type'] = 'application/json';
    body = options.raw;
  } else if (options.body !== undefined) {
    if (options.form === true) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(options.body).toString();
    } else {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
  }

  const response = await fetch(`${base}${route}`, { method, headers, body });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (error) {
    json = null;
  }

  return {
    status: response.status,
    json,
    text,
    cookie: sessionCookie(response),
    setCookies: setCookieLines(response),
  };
}

function errorCodes(payload) {
  return (payload.errors || []).map((error) => error.code);
}

function storeHash() {
  if (!fs.existsSync(STORE_PATH)) {
    return 'absent';
  }
  return crypto.createHash('sha256').update(fs.readFileSync(STORE_PATH)).digest('hex');
}

function readStore() {
  return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
}

function closeAllRooms() {
  for (const room of rooms.listRooms()) {
    for (const member of [...room.members]) {
      rooms.leaveRoom(member.account, 'cleanup');
    }
  }
}

// Signs an account in and returns its cookie.
async function signIn(username, password) {
  const result = await call('POST', '/api/login', { body: { username, password } });
  assert.strictEqual(result.status, 200, `sign in of ${username} should succeed`);
  assert.ok(result.cookie);
  return result.cookie;
}

test.before(async () => {
  const started = await listen(buildApp());
  server = started.listener;
  base = started.base;
});

test.beforeEach(async () => {
  closeAllRooms();
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  if (fs.existsSync(`${STORE_PATH}.tmp`)) {
    fs.rmSync(`${STORE_PATH}.tmp`);
  }
  await accountStore.init();
});

test.after(() => {
  closeAllRooms();
  server.close();
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  if (fs.existsSync(`${STORE_PATH}.tmp`)) {
    fs.rmSync(`${STORE_PATH}.tmp`);
  }
  delete process.env.ACCOUNT_STORE_FILE;
});

// ---------------------------------------------------------------------------
// GET /api/session
// ---------------------------------------------------------------------------

test('a visitor without a session is reported as signed out', async () => {
  const result = await call('GET', '/api/session');

  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.json.ok, true);
  assert.strictEqual(result.json.signedIn, false);
  assert.strictEqual(result.json.account, null);
});

test('reading the session state does not start a session of its own', async () => {
  const result = await call('GET', '/api/session');

  assert.deepStrictEqual(result.setCookies, []);
  assert.strictEqual(result.cookie, null);
});

test('a signed in visitor is reported with the account name', async () => {
  const cookie = await signIn('player1', 'player1pass');
  const result = await call('GET', '/api/session', { cookie });

  assert.strictEqual(result.json.signedIn, true);
  assert.deepStrictEqual(result.json.account, { username: 'player1' });
});

// ---------------------------------------------------------------------------
// POST /api/register: success
// ---------------------------------------------------------------------------

test('a valid registration creates the account and signs it in', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 201);
  assert.strictEqual(result.json.ok, true);
  assert.deepStrictEqual(result.json.account, { username: 'newcomer' });
  assert.strictEqual(result.json.redirect, '/lobby.html');
  assert.ok(result.cookie);
});

test('the session handed out by a registration is usable straight away', async () => {
  const registered = await call('POST', '/api/register', {
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  const check = await call('GET', '/api/session', { cookie: registered.cookie });

  assert.strictEqual(check.json.signedIn, true);
  assert.deepStrictEqual(check.json.account, { username: 'newcomer' });
});

test('a registration stores a hash rather than the password', async () => {
  await call('POST', '/api/register', {
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  const stored = readStore().accounts.find((account) => account.username === 'newcomer');
  assert.ok(stored);
  assert.match(stored.passwordHash, /^\$2[aby]\$/);
  assert.strictEqual(stored.passwordHash.includes('abc12345'), false);
  assert.strictEqual(stored.sessionId !== null, true, 'the new session should be recorded');
});

test('the username is stored without surrounding spaces', async () => {
  await call('POST', '/api/register', {
    body: { username: '  padded  ', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.ok(accountStore.findByUsername('padded'));
  assert.strictEqual(accountStore.findByUsername('padded').username, 'padded');
});

test('a registration can also be sent form encoded', async () => {
  const result = await call('POST', '/api/register', {
    form: true,
    body: { username: 'formuser', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 201);
  assert.deepStrictEqual(result.json.account, { username: 'formuser' });
});

test('the session cookie lasts seven days and is not readable from a script', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  const line = result.setCookies.find((entry) => entry.startsWith('connect.sid='));
  assert.ok(line);
  assert.match(line, /HttpOnly/i);
  assert.match(line, /SameSite=Lax/i);

  // The lifetime is sent as an expiry date rather than as Max-Age.
  const expiry = /Expires=([^;]+)/i.exec(line);
  assert.ok(expiry, `the cookie should carry an expiry, got ${line}`);
  const remainingMs = Date.parse(expiry[1]) - Date.now();
  assert.ok(
    remainingMs > SEVEN_DAYS_MS - 60_000 && remainingMs <= SEVEN_DAYS_MS,
    `the cookie should expire in seven days, ${remainingMs} ms were left`,
  );
});

// ---------------------------------------------------------------------------
// POST /api/register: the five rejections of UC-01 A1 to A5
// ---------------------------------------------------------------------------

test('empty registration fields are named one by one', async () => {
  const result = await call('POST', '/api/register', { body: {} });

  assert.strictEqual(result.status, 400);
  assert.strictEqual(result.json.ok, false);
  assert.deepStrictEqual(errorCodes(result.json), [
    'missing_username',
    'missing_password',
    'missing_confirm_password',
  ]);
  assert.deepStrictEqual(
    result.json.errors.map((error) => error.field),
    ['username', 'password', 'confirmPassword'],
  );
});

test('a malformed username is rejected with its own code', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'a b', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['invalid_username']);
});

test('a username that is already taken is rejected with its own code', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'player1', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['username_taken']);
});

test('a taken username is recognised whatever its case', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'PLAYER1', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['username_taken']);
});

test('a weak password is rejected with its own code', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'newcomer', password: 'abcdefgh', confirmPassword: 'abcdefgh' },
  });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['weak_password']);
});

test('a mismatched confirmation is rejected with its own code', async () => {
  const result = await call('POST', '/api/register', {
    body: { username: 'newcomer', password: 'abc12345', confirmPassword: 'abc123456' },
  });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['password_mismatch']);
});

test('a rejected registration leaves the store byte for byte unchanged', async () => {
  const before = storeHash();

  const submissions = [
    {},
    { username: 'ab', password: 'abc12345', confirmPassword: 'abc12345' },
    { username: 'player1', password: 'abc12345', confirmPassword: 'abc12345' },
    { username: 'newcomer', password: 'short', confirmPassword: 'short' },
    { username: 'newcomer', password: 'abc12345', confirmPassword: 'different' },
  ];
  for (const body of submissions) {
    const result = await call('POST', '/api/register', { body });
    assert.strictEqual(result.status, 400, `submission ${JSON.stringify(body)}`);
  }

  assert.strictEqual(storeHash(), before);
});

test('a registration from a signed in visitor is refused with its own code', async () => {
  const cookie = await signIn('player1', 'player1pass');

  const result = await call('POST', '/api/register', {
    cookie,
    body: { username: 'another', password: 'abc12345', confirmPassword: 'abc12345' },
  });

  assert.strictEqual(result.status, 409);
  assert.deepStrictEqual(errorCodes(result.json), ['already_signed_in']);
  assert.strictEqual(accountStore.findByUsername('another'), null);
});

test('a malformed JSON body is answered as a client error, not a crash', async () => {
  const result = await call('POST', '/api/register', { raw: '{"username":' });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['invalid_body']);
});

test('losing a race for the same username is reported as a taken name', async () => {
  // The validation pass sees the name as free, and another registration claims
  // it before this one writes; the route has to answer instead of crashing.
  const working = accountStore.createAccount;
  accountStore.createAccount = () => null;
  try {
    const result = await call('POST', '/api/register', {
      body: { username: 'contested', password: 'abc12345', confirmPassword: 'abc12345' },
    });

    assert.strictEqual(result.status, 400);
    assert.deepStrictEqual(errorCodes(result.json), ['username_taken']);
    assert.strictEqual(result.json.errors[0].field, 'username');
    assert.strictEqual(result.cookie, null);
  } finally {
    accountStore.createAccount = working;
  }
});

// ---------------------------------------------------------------------------
// POST /api/login
// ---------------------------------------------------------------------------

test('a correct sign in returns the account and a session cookie', async () => {
  const result = await call('POST', '/api/login', {
    body: { username: 'player1', password: 'player1pass' },
  });

  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.json.ok, true);
  assert.deepStrictEqual(result.json.account, { username: 'player1' });
  assert.strictEqual(result.json.redirect, '/lobby.html');
  assert.ok(result.cookie);
});

test('the account name is matched without regard to case', async () => {
  const result = await call('POST', '/api/login', {
    body: { username: 'Player1', password: 'player1pass' },
  });

  assert.strictEqual(result.status, 200);
  assert.deepStrictEqual(result.json.account, { username: 'player1' });
});

test('a wrong password and an unknown account share one answer', async () => {
  const wrongPassword = await call('POST', '/api/login', {
    body: { username: 'player1', password: 'wrongpass1' },
  });
  const unknownAccount = await call('POST', '/api/login', {
    body: { username: 'nobody', password: 'wrongpass1' },
  });

  assert.strictEqual(wrongPassword.status, 400);
  assert.strictEqual(unknownAccount.status, 400);
  assert.deepStrictEqual(errorCodes(wrongPassword.json), ['invalid_credentials']);
  assert.deepStrictEqual(errorCodes(unknownAccount.json), ['invalid_credentials']);
  assert.deepStrictEqual(wrongPassword.json, unknownAccount.json);
});

test('empty sign in fields are named one by one', async () => {
  const result = await call('POST', '/api/login', { body: {} });

  assert.strictEqual(result.status, 400);
  assert.deepStrictEqual(errorCodes(result.json), ['missing_username', 'missing_password']);
});

test('a failed sign in hands out no session', async () => {
  const result = await call('POST', '/api/login', {
    body: { username: 'player1', password: 'wrongpass1' },
  });

  assert.strictEqual(result.cookie, null);
});

test('signing in again from the same session is answered instead of repeated', async () => {
  const cookie = await signIn('player1', 'player1pass');

  const again = await call('POST', '/api/login', {
    cookie,
    body: { username: 'player1', password: 'player1pass' },
  });

  assert.strictEqual(again.status, 200);
  assert.strictEqual(again.json.alreadySignedIn, true);
  assert.strictEqual(again.json.account.username, 'player1');
});

test('a second sign in ends the session the account held before', async () => {
  const older = await signIn('player1', 'player1pass');
  const newer = await signIn('player1', 'player1pass');

  assert.notStrictEqual(older, newer);

  const withOlder = await call('GET', '/api/session', { cookie: older });
  const withNewer = await call('GET', '/api/session', { cookie: newer });

  assert.strictEqual(withOlder.status, 401);
  assert.deepStrictEqual(errorCodes(withOlder.json), ['session_terminated']);
  assert.strictEqual(withNewer.status, 200);
  assert.strictEqual(withNewer.json.signedIn, true);
});

test('signing in one account leaves the session of the other working', async () => {
  const first = await signIn('player1', 'player1pass');
  const second = await signIn('player2', 'player2pass');

  assert.strictEqual((await call('GET', '/api/session', { cookie: first })).json.signedIn, true);
  assert.strictEqual((await call('GET', '/api/session', { cookie: second })).json.signedIn, true);
});

test('a sign in releases the seat the account held in a room', async () => {
  rooms.createRoom('player1');
  assert.ok(rooms.roomOf('player1'));

  await signIn('player1', 'player1pass');

  assert.strictEqual(rooms.roomOf('player1'), null);
});

test('the store records the session identifier the cookie carries', async () => {
  const cookie = await signIn('player1', 'player1pass');
  const recorded = readStore().accounts.find((account) => account.username === 'player1');

  assert.ok(recorded.sessionId);
  const value = decodeURIComponent(cookie.split('=')[1]);
  assert.ok(
    value.startsWith(`s:${recorded.sessionId}.`),
    `the cookie should carry the recorded session, got ${value}`,
  );
});

// ---------------------------------------------------------------------------
// POST /api/logout
// ---------------------------------------------------------------------------

test('signing out ends the session and redirects to the front page', async () => {
  const cookie = await signIn('player1', 'player1pass');

  const result = await call('POST', '/api/logout', { cookie });

  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.json.ok, true);
  assert.strictEqual(result.json.signedIn, false);
  assert.strictEqual(result.json.redirect, '/');
});

test('signing out clears the session cookie', async () => {
  const cookie = await signIn('player1', 'player1pass');

  const result = await call('POST', '/api/logout', { cookie });

  const line = result.setCookies.find((entry) => entry.startsWith('connect.sid='));
  assert.ok(line);
  assert.match(line, /Expires=Thu, 01 Jan 1970/);
});

test('the session is gone after signing out', async () => {
  const cookie = await signIn('player1', 'player1pass');
  await call('POST', '/api/logout', { cookie });

  const check = await call('GET', '/api/session', { cookie });

  assert.strictEqual(check.status, 200);
  assert.strictEqual(check.json.signedIn, false);
  assert.strictEqual(check.json.account, null);
});

test('signing out forgets the recorded session identifier', async () => {
  const cookie = await signIn('player1', 'player1pass');
  await call('POST', '/api/logout', { cookie });

  const recorded = readStore().accounts.find((account) => account.username === 'player1');
  assert.strictEqual(recorded.sessionId, null);
});

test('signing out releases the seat the account held in a room', async () => {
  const cookie = await signIn('player1', 'player1pass');
  rooms.createRoom('player1');

  await call('POST', '/api/logout', { cookie });

  assert.strictEqual(rooms.roomOf('player1'), null);
});

test('signing out without a session answers the same way', async () => {
  const result = await call('POST', '/api/logout');

  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.json.signedIn, false);
  assert.strictEqual(result.json.redirect, '/');
});

test('signing out twice is harmless', async () => {
  const cookie = await signIn('player1', 'player1pass');
  await call('POST', '/api/logout', { cookie });

  const second = await call('POST', '/api/logout', { cookie });

  assert.strictEqual(second.status, 200);
  assert.strictEqual(second.json.signedIn, false);
});

test('signing out does not disturb another account', async () => {
  const first = await signIn('player1', 'player1pass');
  const second = await signIn('player2', 'player2pass');

  await call('POST', '/api/logout', { cookie: first });

  assert.strictEqual((await call('GET', '/api/session', { cookie: second })).json.signedIn, true);
});

test('signing out with a session that was taken over answers session_terminated', async () => {
  const older = await signIn('player1', 'player1pass');
  await signIn('player1', 'player1pass');

  const result = await call('POST', '/api/logout', { cookie: older });

  // The guard drops the stale session before the route runs.
  assert.strictEqual(result.status, 401);
  assert.deepStrictEqual(errorCodes(result.json), ['session_terminated']);
});

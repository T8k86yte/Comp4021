'use strict';

// One account holds one session at a time (UC-02 step 6). The guard compares the
// identifier of the session that carries a request with the identifier recorded
// for the account, and drops the request when a newer sign in has replaced it.
//
// The account store is redirected to a temporary file, so the tests never read
// or write the store a real server uses.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-session-guard-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const accountStore = require('./accountStore');
const { COOKIE_NAME, isSignedIn, enforceSingleSession } = require('./sessionGuard');

function removeFile(file) {
  if (fs.existsSync(file)) {
    fs.rmSync(file);
  }
}

test.beforeEach(async () => {
  removeFile(STORE_PATH);
  removeFile(`${STORE_PATH}.tmp`);
  await accountStore.init();
});

test.after(() => {
  removeFile(STORE_PATH);
  removeFile(`${STORE_PATH}.tmp`);
  delete process.env.ACCOUNT_STORE_FILE;
});

// A session object shaped like the one express-session hands to a route.
function makeSession({ account, id, destroyError = null } = {}) {
  const session = {
    account,
    id,
    destroyCalls: 0,
    destroyed: false,
    destroy(callback) {
      session.destroyCalls += 1;
      if (destroyError) {
        return callback(destroyError);
      }
      session.destroyed = true;
      return callback();
    },
  };
  return session;
}

function makeResponse() {
  const calls = { status: null, body: null, clearedCookies: [] };
  const response = {
    calls,
    status(code) {
      calls.status = code;
      return response;
    },
    json(body) {
      calls.body = body;
      return response;
    },
    clearCookie(name) {
      calls.clearedCookies.push(name);
      return response;
    },
  };
  return response;
}

function run(session, requestPath = '/api/session') {
  const request = { session, path: requestPath };
  const response = makeResponse();
  const passed = [];

  enforceSingleSession(request, response, (...args) => passed.push(args));

  return { response, passed };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('the cookie name matches the one express-session issues', () => {
  assert.strictEqual(COOKIE_NAME, 'connect.sid');
});

// ---------------------------------------------------------------------------
// isSignedIn
// ---------------------------------------------------------------------------

test('a request without a session is not signed in', () => {
  assert.strictEqual(isSignedIn(undefined), false);
  assert.strictEqual(isSignedIn(null), false);
});

test('a session without an account is not signed in', () => {
  assert.strictEqual(isSignedIn({ id: 'session-a' }), false);
});

test('a session without an identifier is not signed in', () => {
  assert.strictEqual(isSignedIn({ account: 'player1' }), false);
});

test('a session that carries an unknown account is not signed in', () => {
  assert.strictEqual(isSignedIn(makeSession({ account: 'nobody', id: 'session-a' })), false);
});

test('a session is signed in only while its identifier is the recorded one', () => {
  accountStore.setSessionId('player1', 'session-a');

  assert.strictEqual(isSignedIn(makeSession({ account: 'player1', id: 'session-a' })), true);
  assert.strictEqual(isSignedIn(makeSession({ account: 'player1', id: 'session-b' })), false);
});

test('a session is refused as soon as another sign in records a newer one', () => {
  accountStore.setSessionId('player1', 'session-a');
  const older = makeSession({ account: 'player1', id: 'session-a' });
  assert.strictEqual(isSignedIn(older), true);

  accountStore.setSessionId('player1', 'session-b');

  assert.strictEqual(isSignedIn(older), false);
});

test('a signed out account has no signed in session any more', () => {
  accountStore.setSessionId('player1', 'session-a');
  accountStore.clearSessionId('player1', 'session-a');

  assert.strictEqual(isSignedIn(makeSession({ account: 'player1', id: 'session-a' })), false);
});

test('two accounts keep separate session identifiers', () => {
  accountStore.setSessionId('player1', 'session-a');
  accountStore.setSessionId('player2', 'session-b');

  assert.strictEqual(isSignedIn(makeSession({ account: 'player1', id: 'session-a' })), true);
  assert.strictEqual(isSignedIn(makeSession({ account: 'player2', id: 'session-b' })), true);
  assert.strictEqual(isSignedIn(makeSession({ account: 'player1', id: 'session-b' })), false);
});

// ---------------------------------------------------------------------------
// enforceSingleSession: requests that are let through
// ---------------------------------------------------------------------------

test('a request without a session is let through', () => {
  const { passed, response } = run(undefined);

  assert.strictEqual(passed.length, 1);
  assert.deepStrictEqual(passed[0], []);
  assert.strictEqual(response.calls.status, null);
});

test('a session without an account is let through untouched', () => {
  const session = makeSession({});
  const { passed } = run(session);

  assert.strictEqual(passed.length, 1);
  assert.strictEqual(session.destroyCalls, 0);
});

test('a current session is let through untouched', () => {
  accountStore.setSessionId('player1', 'session-a');
  const session = makeSession({ account: 'player1', id: 'session-a' });

  const { passed, response } = run(session);

  assert.strictEqual(passed.length, 1);
  assert.strictEqual(session.destroyCalls, 0);
  assert.strictEqual(response.calls.status, null);
});

// ---------------------------------------------------------------------------
// enforceSingleSession: a session taken over elsewhere
// ---------------------------------------------------------------------------

test('a stale session on an API path is answered with 401 session_terminated', () => {
  accountStore.setSessionId('player1', 'session-b');
  const session = makeSession({ account: 'player1', id: 'session-a' });

  const { passed, response } = run(session, '/api/session');

  assert.strictEqual(passed.length, 0, 'the route must not run');
  assert.strictEqual(session.destroyed, true);
  assert.strictEqual(response.calls.status, 401);
  assert.strictEqual(response.calls.body.ok, false);
  assert.strictEqual(response.calls.body.errors.length, 1);
  assert.strictEqual(response.calls.body.errors[0].code, 'session_terminated');
  assert.strictEqual(response.calls.errors, undefined);
  assert.ok(response.calls.body.errors[0].message.length > 0);
  assert.deepStrictEqual(response.calls.clearedCookies, [COOKIE_NAME]);
});

test('a stale session on a page path is dropped and the page still loads', () => {
  accountStore.setSessionId('player1', 'session-b');
  const session = makeSession({ account: 'player1', id: 'session-a' });

  const { passed, response } = run(session, '/lobby.html');

  assert.strictEqual(session.destroyed, true);
  assert.strictEqual(passed.length, 1);
  assert.deepStrictEqual(passed[0], []);
  assert.strictEqual(response.calls.status, null);
  assert.strictEqual(response.calls.body, null);
});

test('the stale session is destroyed before the response is sent', () => {
  accountStore.setSessionId('player1', 'session-b');
  const session = makeSession({ account: 'player1', id: 'session-a' });

  run(session, '/api/session');

  assert.strictEqual(session.destroyCalls, 1);
});

test('a failure while destroying the session is passed to the error handler', () => {
  accountStore.setSessionId('player1', 'session-b');
  const failure = new Error('store unavailable');
  const session = makeSession({ account: 'player1', id: 'session-a', destroyError: failure });

  const { passed, response } = run(session, '/api/session');

  assert.strictEqual(passed.length, 1);
  assert.strictEqual(passed[0][0], failure);
  assert.strictEqual(response.calls.status, null);
});

test('a session whose account was removed from the store is treated as stale', () => {
  const session = makeSession({ account: 'deleted-account', id: 'session-a' });

  const { passed, response } = run(session, '/api/session');

  assert.strictEqual(passed.length, 0);
  assert.strictEqual(response.calls.status, 401);
  assert.strictEqual(response.calls.body.errors[0].code, 'session_terminated');
});

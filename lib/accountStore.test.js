'use strict';

// The account store behind data/accounts.json: seeding, lookups, the single
// session identifier of each account and the atomic write.
//
// The module reads its location once, at require time, so the override has to be
// in place before the module is loaded. Every test therefore runs against a file
// in the system temporary directory and never touches the store a real server
// uses.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-account-store-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const accountStore = require('./accountStore');

function removeFile(file) {
  if (fs.existsSync(file)) {
    fs.rmSync(file);
  }
}

function readStoreFile() {
  return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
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

// ---------------------------------------------------------------------------
// Location of the store
// ---------------------------------------------------------------------------

test('the store location follows the override so tests never touch the real file', () => {
  assert.strictEqual(accountStore.STORE_FILE, STORE_PATH);
  assert.ok(fs.existsSync(STORE_PATH));
});

// ---------------------------------------------------------------------------
// First start: seeding
// ---------------------------------------------------------------------------

test('a missing store file is created and seeded with the demo accounts', () => {
  const stored = readStoreFile();

  assert.strictEqual(stored.version, 1);
  assert.deepStrictEqual(
    stored.accounts.map((account) => account.username),
    ['player1', 'player2'],
  );
});

test('the seeded accounts are stored as bcrypt hashes, never as plain text', () => {
  for (const account of readStoreFile().accounts) {
    assert.match(account.passwordHash, /^\$2[aby]\$/);
    assert.notStrictEqual(account.passwordHash, 'player1pass');
    assert.notStrictEqual(account.passwordHash, 'player2pass');
    assert.strictEqual(account.passwordHash.includes(account.username), false);
  }
});

test('a seeded account records when it was created and holds no session', () => {
  const [first] = readStoreFile().accounts;

  assert.ok(!Number.isNaN(Date.parse(first.createdAt)));
  assert.strictEqual(first.sessionId, null);
});

test('seeding happens once; a second start loads the existing file', async () => {
  const before = readStoreFile();
  await accountStore.init();

  const after = readStoreFile();
  assert.strictEqual(after.accounts.length, 2);
  assert.strictEqual(after.accounts[0].passwordHash, before.accounts[0].passwordHash);
});

test('a store written earlier is loaded instead of being reseeded', async () => {
  removeFile(STORE_PATH);
  fs.writeFileSync(STORE_PATH, JSON.stringify({
    version: 1,
    accounts: [{ username: 'kept', passwordHash: 'hash', createdAt: 'now', sessionId: null }],
  }), 'utf8');

  await accountStore.init();

  assert.deepStrictEqual(accountStore.listAccounts().map((account) => account.username), ['kept']);
});

test('a store file that is not valid JSON stops the start', async () => {
  removeFile(STORE_PATH);
  fs.writeFileSync(STORE_PATH, '{not json', 'utf8');

  await assert.rejects(accountStore.init());
});

test('a store file without an accounts array stops the start', async () => {
  removeFile(STORE_PATH);
  fs.writeFileSync(STORE_PATH, JSON.stringify({ version: 1 }), 'utf8');

  await assert.rejects(accountStore.init(), /not a valid account store/);
});

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

test('a lookup ignores the case of the username', () => {
  assert.ok(accountStore.findByUsername('Player1'));
  assert.ok(accountStore.findByUsername('PLAYER2'));
});

test('a lookup ignores surrounding spaces', () => {
  assert.strictEqual(accountStore.findByUsername('  player1  ').username, 'player1');
});

test('an unknown username is reported as null', () => {
  assert.strictEqual(accountStore.findByUsername('nobody'), null);
});

test('an empty username is reported as null', () => {
  assert.strictEqual(accountStore.findByUsername(''), null);
});

test('a taken username is recognised in any spelling', () => {
  assert.strictEqual(accountStore.isUsernameTaken('player1'), true);
  assert.strictEqual(accountStore.isUsernameTaken('Player1'), true);
  assert.strictEqual(accountStore.isUsernameTaken('player3'), false);
});

test('listAccounts returns a new array, so adding to it adds no account', () => {
  const listed = accountStore.listAccounts();
  listed.push({ username: 'ghost' });

  assert.strictEqual(accountStore.listAccounts().length, 2);
  assert.strictEqual(accountStore.findByUsername('ghost'), null);
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test('a new account is created with the given name and hash', () => {
  const account = accountStore.createAccount({ username: 'newcomer', passwordHash: 'hashed' });

  assert.ok(account);
  assert.strictEqual(account.username, 'newcomer');
  assert.strictEqual(account.passwordHash, 'hashed');
  assert.strictEqual(account.sessionId, null);
  assert.ok(!Number.isNaN(Date.parse(account.createdAt)));
});

test('a new account survives the next load', async () => {
  accountStore.createAccount({ username: 'newcomer', passwordHash: 'hashed' });

  await accountStore.init();

  assert.ok(accountStore.findByUsername('newcomer'));
  assert.strictEqual(readStoreFile().accounts.length, 3);
});

test('a username that is already taken is refused', () => {
  assert.strictEqual(accountStore.createAccount({ username: 'player1', passwordHash: 'x' }), null);
  assert.strictEqual(accountStore.listAccounts().length, 2);
});

test('a taken name is refused whatever the case', () => {
  assert.strictEqual(accountStore.createAccount({ username: 'PLAYER1', passwordHash: 'x' }), null);
});

test('the spelling of a new username is kept as submitted', () => {
  const account = accountStore.createAccount({ username: 'MixedCase', passwordHash: 'x' });

  assert.strictEqual(account.username, 'MixedCase');
  assert.strictEqual(accountStore.findByUsername('mixedcase').username, 'MixedCase');
});

// ---------------------------------------------------------------------------
// The single session identifier
// ---------------------------------------------------------------------------

test('a session identifier can be recorded and read back', () => {
  assert.strictEqual(accountStore.setSessionId('player1', 'session-a'), true);
  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-a'), true);
  assert.strictEqual(readStoreFile().accounts[0].sessionId, 'session-a');
});

test('recording a newer session ends the earlier one', () => {
  accountStore.setSessionId('player1', 'session-a');
  accountStore.setSessionId('player1', 'session-b');

  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-a'), false);
  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-b'), true);
});

test('a session identifier can be recorded for an unknown account only in vain', () => {
  assert.strictEqual(accountStore.setSessionId('nobody', 'session-a'), false);
});

test('an empty identifier clears the record instead of storing it', () => {
  accountStore.setSessionId('player1', 'session-a');
  accountStore.setSessionId('player1', '');

  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-a'), false);
  assert.strictEqual(readStoreFile().accounts[0].sessionId, null);
});

test('clearing with a matching identifier ends the session', () => {
  accountStore.setSessionId('player1', 'session-a');

  assert.strictEqual(accountStore.clearSessionId('player1', 'session-a'), true);
  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-a'), false);
});

test('clearing with an outdated identifier leaves the newer session working', () => {
  accountStore.setSessionId('player1', 'session-b');

  assert.strictEqual(accountStore.clearSessionId('player1', 'session-a'), false);
  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-b'), true);
});

test('clearing without an identifier does nothing', () => {
  accountStore.setSessionId('player1', 'session-a');

  assert.strictEqual(accountStore.clearSessionId('player1', null), false);
  assert.strictEqual(accountStore.clearSessionId('player1', ''), false);
  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-a'), true);
});

test('clearing an unknown account does nothing', () => {
  assert.strictEqual(accountStore.clearSessionId('nobody', 'session-a'), false);
});

test('an account with no recorded session accepts no identifier', () => {
  assert.strictEqual(accountStore.isSessionCurrent('player1', 'session-a'), false);
  assert.strictEqual(accountStore.isSessionCurrent('player1', null), false);
  assert.strictEqual(accountStore.isSessionCurrent('nobody', 'session-a'), false);
});

test('the session record survives a reload and is shared with the next start', async () => {
  accountStore.setSessionId('player2', 'session-z');
  await accountStore.init();

  assert.strictEqual(accountStore.isSessionCurrent('player2', 'session-z'), true);
});

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

test('a write leaves no temporary file behind', () => {
  accountStore.createAccount({ username: 'newcomer', passwordHash: 'x' });

  assert.strictEqual(fs.existsSync(`${STORE_PATH}.tmp`), false);
});

test('the written file is human readable JSON with a trailing newline', () => {
  const raw = fs.readFileSync(STORE_PATH, 'utf8');

  assert.ok(raw.endsWith('\n'));
  assert.ok(raw.includes('\n  "accounts": ['));
  assert.doesNotThrow(() => JSON.parse(raw));
});

test('a failed write is reported and the account is not kept in memory', () => {
  const working = fs.writeFileSync;
  fs.writeFileSync = () => {
    throw new Error('disk full');
  };
  try {
    assert.throws(
      () => accountStore.createAccount({ username: 'doomed', passwordHash: 'x' }),
      /disk full/,
    );
  } finally {
    fs.writeFileSync = working;
  }

  assert.strictEqual(accountStore.listAccounts().length, 2);
  assert.strictEqual(accountStore.findByUsername('doomed'), null);
});

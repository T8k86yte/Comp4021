'use strict';

// The registry of live Socket.IO connections by account. Account routes use it
// to end the sockets of an account that signs out, and room handling uses it to
// find the seat of a player who leaves.

const test = require('node:test');
const assert = require('node:assert');

const socketRegistry = require('./socketRegistry');

function makeSocket(id, account) {
  const emitted = [];
  const socket = {
    id,
    data: account === undefined ? {} : { account },
    emitted,
    disconnected: false,
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    disconnect() {
      socket.disconnected = true;
    },
  };
  return socket;
}

// A stand-in Socket.IO server exposing the only shape the registry reads.
function makeIo(socketList = []) {
  const map = new Map();
  for (const socket of socketList) {
    map.set(socket.id, socket);
  }
  return { sockets: { sockets: map }, map };
}

test.beforeEach(() => {
  socketRegistry.attach(null);
});

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

test('no sockets are found before a server is attached', () => {
  socketRegistry.attach(null);

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player1'), []);
});

test('sockets are found by the account that opened them', () => {
  const first = makeSocket('s1', 'player1');
  const second = makeSocket('s2', 'player2');
  socketRegistry.attach(makeIo([first, second]));

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player1'), [first]);
  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player2'), [second]);
});

test('every socket of one account is returned', () => {
  const first = makeSocket('s1', 'player1');
  const second = makeSocket('s2', 'player1');
  socketRegistry.attach(makeIo([first, second]));

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player1'), [first, second]);
});

test('an account with no live socket is reported as an empty list', () => {
  socketRegistry.attach(makeIo([makeSocket('s1', 'player1')]));

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player2'), []);
});

test('an empty account name finds nothing', () => {
  socketRegistry.attach(makeIo([makeSocket('s1', 'player1')]));

  assert.deepStrictEqual(socketRegistry.socketsOfAccount(''), []);
  assert.deepStrictEqual(socketRegistry.socketsOfAccount(undefined), []);
  assert.deepStrictEqual(socketRegistry.socketsOfAccount(null), []);
});

test('a socket opened without an account belongs to no one', () => {
  socketRegistry.attach(makeIo([makeSocket('s1')]));

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player1'), []);
});

test('a lookup reflects sockets that opened after the server was attached', () => {
  const io = makeIo();
  socketRegistry.attach(io);
  const late = makeSocket('s9', 'player1');
  io.map.set(late.id, late);

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player1'), [late]);
});

// ---------------------------------------------------------------------------
// Broadcast to one account
// ---------------------------------------------------------------------------

test('an event reaches every socket of the account', () => {
  const first = makeSocket('s1', 'player1');
  const second = makeSocket('s2', 'player1');
  socketRegistry.attach(makeIo([first, second]));

  socketRegistry.emitToAccount('player1', 'room:state', { phase: 'waiting' });

  assert.deepStrictEqual(first.emitted, [{ event: 'room:state', payload: { phase: 'waiting' } }]);
  assert.deepStrictEqual(second.emitted, [{ event: 'room:state', payload: { phase: 'waiting' } }]);
});

test('an event does not reach another account', () => {
  const mine = makeSocket('s1', 'player1');
  const other = makeSocket('s2', 'player2');
  socketRegistry.attach(makeIo([mine, other]));

  socketRegistry.emitToAccount('player1', 'room:state', {});

  assert.strictEqual(mine.emitted.length, 1);
  assert.strictEqual(other.emitted.length, 0);
});

test('sending to an account with no socket does nothing', () => {
  socketRegistry.attach(makeIo([makeSocket('s1', 'player1')]));

  assert.doesNotThrow(() => socketRegistry.emitToAccount('player2', 'room:state', {}));
});

test('sending before a server is attached does nothing', () => {
  socketRegistry.attach(null);

  assert.doesNotThrow(() => socketRegistry.emitToAccount('player1', 'room:state', {}));
});

test('sending to an empty account does nothing', () => {
  const socket = makeSocket('s1', 'player1');
  socketRegistry.attach(makeIo([socket]));

  socketRegistry.emitToAccount(null, 'room:state', {});

  assert.strictEqual(socket.emitted.length, 0);
});

// ---------------------------------------------------------------------------
// Replacing an older connection of the same account
// ---------------------------------------------------------------------------

test('a newer connection closes the older sockets of the same account', () => {
  const older = makeSocket('s1', 'player1');
  const newer = makeSocket('s2', 'player1');
  socketRegistry.attach(makeIo([older, newer]));

  const closed = socketRegistry.disconnectOthers('player1', newer);

  assert.strictEqual(closed, 1);
  assert.strictEqual(older.disconnected, true);
  assert.strictEqual(newer.disconnected, false);
});

test('replacing reports zero when the account holds a single socket', () => {
  const only = makeSocket('s1', 'player1');
  socketRegistry.attach(makeIo([only]));

  assert.strictEqual(socketRegistry.disconnectOthers('player1', only), 0);
});

test('replacing two older sockets reports both', () => {
  const first = makeSocket('s1', 'player1');
  const second = makeSocket('s2', 'player1');
  const newer = makeSocket('s3', 'player1');
  socketRegistry.attach(makeIo([first, second, newer]));

  const closed = socketRegistry.disconnectOthers('player1', newer);

  assert.strictEqual(closed, 2);
  assert.strictEqual(first.disconnected, true);
  assert.strictEqual(second.disconnected, true);
  assert.strictEqual(newer.disconnected, false);
});

test('replacing one account leaves the sockets of another alone', () => {
  const mine = makeSocket('s1', 'player1');
  const other = makeSocket('s2', 'player2');
  const newer = makeSocket('s3', 'player1');
  socketRegistry.attach(makeIo([mine, other, newer]));

  socketRegistry.disconnectOthers('player1', newer);

  assert.strictEqual(other.disconnected, false);
});

// ---------------------------------------------------------------------------
// Closing every socket of an account
// ---------------------------------------------------------------------------

test('signing out closes every socket of the account', () => {
  const first = makeSocket('s1', 'player1');
  const second = makeSocket('s2', 'player1');
  const other = makeSocket('s3', 'player2');
  socketRegistry.attach(makeIo([first, second, other]));

  const closed = socketRegistry.disconnectAccount('player1');

  assert.strictEqual(closed, 2);
  assert.strictEqual(first.disconnected, true);
  assert.strictEqual(second.disconnected, true);
  assert.strictEqual(other.disconnected, false);
});

test('signing out an account with no socket reports zero', () => {
  socketRegistry.attach(makeIo([makeSocket('s1', 'player1')]));

  assert.strictEqual(socketRegistry.disconnectAccount('player2'), 0);
});

test('signing out before a server is attached reports zero', () => {
  socketRegistry.attach(null);

  assert.strictEqual(socketRegistry.disconnectAccount('player1'), 0);
});

test('signing out an empty account reports zero', () => {
  const socket = makeSocket('s1', 'player1');
  socketRegistry.attach(makeIo([socket]));

  assert.strictEqual(socketRegistry.disconnectAccount(null), 0);
  assert.strictEqual(socket.disconnected, false);
});

test('attaching a different server replaces the previous one', () => {
  const oldSocket = makeSocket('s1', 'player1');
  socketRegistry.attach(makeIo([oldSocket]));

  const newSocket = makeSocket('s2', 'player1');
  socketRegistry.attach(makeIo([newSocket]));

  assert.deepStrictEqual(socketRegistry.socketsOfAccount('player1'), [newSocket]);
});

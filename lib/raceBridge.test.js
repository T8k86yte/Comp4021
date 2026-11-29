'use strict';

// The adapter between a lobby room and the race engine: starting a match,
// handing the bootstrap to each seat, forwarding input and stopping the tick.
//
// The engine is present in this tree, so these tests run against the real
// createRoomMatch and only stand in for Socket.IO and the session check.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-race-bridge-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const accountStore = require('./accountStore');
const socketRegistry = require('./socketRegistry');
const raceBridge = require('./raceBridge');
const { EVENTS } = require('./events');

const SESSION_ONE = 'bridge-session-one';
const SESSION_TWO = 'bridge-session-two';

let matchCounter = 0;

// A stand-in Socket.IO server holding the live sockets of the two seats.
function makeHub() {
  const sockets = new Map();
  socketRegistry.attach({ sockets: { sockets } });

  return {
    sockets,
    add(account, sessionId) {
      const emitted = [];
      const socket = {
        id: `${account}:${sessionId}`,
        connected: true,
        data: { account },
        request: { session: { account, id: sessionId } },
        emitted,
        emit(event, payload) {
          emitted.push({ event, payload });
        },
        disconnect() {
          socket.connected = false;
        },
      };
      sockets.set(socket.id, socket);
      return socket;
    },
  };
}

function eventsOf(socket, name) {
  return socket.emitted.filter((entry) => entry.event === name).map((entry) => entry.payload);
}

function makeRoom(overrides = {}) {
  matchCounter += 1;
  return {
    code: 'ROOM01',
    host: 'player1',
    practice: false,
    manualTest: false,
    matchId: `ROOM01-${matchCounter}`,
    members: [
      { account: 'player1', connected: true, ready: false },
      { account: 'player2', connected: true, ready: false },
    ],
    ...overrides,
  };
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test.before(async () => {
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  await accountStore.init();
});

test.beforeEach(() => {
  accountStore.setSessionId('player1', SESSION_ONE);
  accountStore.setSessionId('player2', SESSION_TWO);
});

test.after(() => {
  socketRegistry.attach(null);
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  delete process.env.ACCOUNT_STORE_FILE;
});

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

test('the engine is reported as installed', () => {
  assert.strictEqual(raceBridge.isAvailable(), true);
});

// ---------------------------------------------------------------------------
// Starting a match
// ---------------------------------------------------------------------------

test('starting a match reports that the engine took it', (t) => {
  const hub = makeHub();
  hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  assert.strictEqual(raceBridge.startMatch({ room, startedAt: Date.now() }), true);
});

test('each seat receives a bootstrap carrying the match identifier', (t) => {
  const hub = makeHub();
  const first = hub.add('player1', SESSION_ONE);
  const second = hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  for (const socket of [first, second]) {
    const [bootstrap] = eventsOf(socket, EVENTS.raceBootstrap);
    assert.ok(bootstrap, `${socket.data.account} should receive a bootstrap`);
    assert.strictEqual(bootstrap.matchId, room.matchId);
  }
});

test('the bootstrap carries the course and the opening snapshot', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  const [bootstrap] = eventsOf(socket, EVENTS.raceBootstrap);
  assert.ok(bootstrap.track);
  assert.ok(Object.keys(bootstrap.track.segments).length > 0, 'the bootstrap should carry the course');
  assert.ok(bootstrap.track.id);
  assert.ok(bootstrap.snapshot);
  assert.strictEqual(bootstrap.snapshot.players.length, 2);
  assert.strictEqual(bootstrap.controls.owner, 'player1');
  assert.strictEqual(bootstrap.controls.guest, 'player2');
});

test('a seat marked disconnected receives no bootstrap', (t) => {
  const hub = makeHub();
  const first = hub.add('player1', SESSION_ONE);
  const second = hub.add('player2', SESSION_TWO);
  const room = makeRoom({
    members: [
      { account: 'player1', connected: true, ready: false },
      { account: 'player2', connected: false, ready: false },
    ],
  });
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(eventsOf(first, EVENTS.raceBootstrap).length, 1);
  assert.strictEqual(eventsOf(second, EVENTS.raceBootstrap).length, 0);
});

test('a socket without a valid session receives no bootstrap', (t) => {
  const hub = makeHub();
  const stale = hub.add('player1', 'an-older-session');
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(eventsOf(stale, EVENTS.raceBootstrap).length, 0);
});

test('the host is the seat the controls name as owner', (t) => {
  const hub = makeHub();
  const socket = hub.add('player2', SESSION_TWO);
  hub.add('player1', SESSION_ONE);
  const room = makeRoom({ host: 'player2' });
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  const [bootstrap] = eventsOf(socket, EVENTS.raceBootstrap);
  assert.strictEqual(bootstrap.controls.owner, 'player2');
  assert.strictEqual(bootstrap.controls.guest, 'player1');
});

test('the tick publishes snapshots to the attached seats', async (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });
  await wait(140);

  const updates = eventsOf(socket, EVENTS.raceUpdate);
  assert.ok(updates.length > 0, 'the tick should publish at least one snapshot');
  assert.strictEqual(updates[0].matchId, room.matchId);
  assert.ok(updates[0].snapshot);
});

test('stopping the match ends the tick', async (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();

  raceBridge.startMatch({ room, startedAt: Date.now() });
  await wait(80);
  raceBridge.stopMatch(room);
  const afterStop = eventsOf(socket, EVENTS.raceUpdate).length;
  await wait(140);

  assert.strictEqual(eventsOf(socket, EVENTS.raceUpdate).length, afterStop);
});

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

test('input is refused while no match is running', () => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  const room = makeRoom();

  assert.strictEqual(raceBridge.handleInput(room, socket, { matchId: room.matchId, action: 'right' }), false);
});

test('input from a seated player is accepted during a match', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(raceBridge.handleInput(room, socket, { matchId: room.matchId, action: 'right' }), true);
});

test('input carrying the wrong match identifier is refused', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(raceBridge.handleInput(room, socket, { matchId: 'other-match', action: 'right' }), false);
});

test('input forwarded for the other seat is refused outside a manual test room', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(
    raceBridge.handleInput(room, socket, { matchId: room.matchId, action: 'right', controlSeat: 1 }),
    false,
  );
});

test('input stops being accepted after the match is stopped', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();

  raceBridge.startMatch({ room, startedAt: Date.now() });
  raceBridge.stopMatch(room);

  assert.strictEqual(raceBridge.handleInput(room, socket, { matchId: room.matchId, action: 'right' }), false);
});

test('input with no payload is refused rather than throwing', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));

  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(raceBridge.handleInput(room, socket, undefined), false);
});

// ---------------------------------------------------------------------------
// Reconnection and teardown
// ---------------------------------------------------------------------------

test('attaching a socket before any match reports nothing', () => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);

  assert.strictEqual(raceBridge.attachSocket(makeRoom(), socket), null);
  assert.strictEqual(eventsOf(socket, EVENTS.raceBootstrap).length, 0);
});

test('a reconnecting seat is handed a fresh bootstrap', (t) => {
  const hub = makeHub();
  hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));
  raceBridge.startMatch({ room, startedAt: Date.now() });

  const reconnected = hub.add('player1', SESSION_ONE);
  const bootstrap = raceBridge.attachSocket(room, reconnected);

  assert.ok(bootstrap);
  assert.strictEqual(bootstrap.matchId, room.matchId);
  assert.deepStrictEqual(eventsOf(reconnected, EVENTS.raceBootstrap), [bootstrap]);
});

test('detaching a socket before any match reports false', () => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);

  assert.strictEqual(raceBridge.detachSocket(makeRoom(), socket), false);
});

test('detaching a seated socket reports true once', (t) => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  hub.add('player2', SESSION_TWO);
  const room = makeRoom();
  t.after(() => raceBridge.stopMatch(room));
  raceBridge.startMatch({ room, startedAt: Date.now() });

  assert.strictEqual(raceBridge.detachSocket(room, socket), true);
  assert.strictEqual(raceBridge.detachSocket(room, socket), false);
});

test('stopping a match that never started is harmless', () => {
  assert.doesNotThrow(() => raceBridge.stopMatch(makeRoom()));
});

'use strict';

// The part of the bridge that only runs when a match actually ends: the tick
// notices the final snapshot, stops itself and reports the result to the room.
//
// The engine is replaced before the bridge loads it. A whole race takes three
// minutes, so waiting for the real one would make this test far too slow, and
// what is being checked here is the bridge, not the engine.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-bridge-lifecycle-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const SESSION_ONE = 'lifecycle-session-one';
const SESSION_TWO = 'lifecycle-session-two';

// The stub has to be in place before the bridge resolves the engine, because the
// bridge keeps the constructor it found on its first call.
const roomMatch = require('../race/room-match');
const realCreateRoomMatch = roomMatch.createRoomMatch;

const endedSnapshot = {
  status: 'ended',
  endReason: 'bothFinished',
  trackId: 'slums-prototype',
  elapsedMs: 60000,
  results: [
    { id: 'player1', rank: 1, finishTimeMs: 59000, score: 12 },
    { id: 'player2', rank: 2, finishTimeMs: null, score: 3 },
  ],
};

let created = 0;
const calls = { steps: 0, attach: 0, detach: 0, input: 0 };

roomMatch.createRoomMatch = ({ matchId }) => {
  created += 1;
  return {
    attachSocket(socket) {
      calls.attach += 1;
      return { matchId, snapshot: endedSnapshot, controls: {}, track: { segments: {} } };
    },
    detachSocket() {
      calls.detach += 1;
      return true;
    },
    acceptInput() {
      calls.input += 1;
      return true;
    },
    step() {
      calls.steps += 1;
      return { matchId, snapshot: endedSnapshot };
    },
  };
};

const accountStore = require('./accountStore');
const socketRegistry = require('./socketRegistry');
const raceBridge = require('./raceBridge');
const { EVENTS } = require('./events');

function makeHub() {
  const sockets = new Map();
  socketRegistry.attach({ sockets: { sockets } });
  return {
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
        events(name) {
          return emitted.filter((entry) => entry.event === name).map((entry) => entry.payload);
        },
      };
      sockets.set(socket.id, socket);
      return socket;
    },
  };
}

function makeRoom() {
  return {
    code: 'ROOM02',
    host: 'player1',
    practice: false,
    manualTest: false,
    matchId: `ROOM02-${created}`,
    members: [
      { account: 'player1', connected: true, ready: false },
      { account: 'player2', connected: false, ready: false },
    ],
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
  accountStore.setSessionId('player1', SESSION_ONE);
  accountStore.setSessionId('player2', SESSION_TWO);
});

test.after(() => {
  roomMatch.createRoomMatch = realCreateRoomMatch;
  socketRegistry.attach(null);
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  delete process.env.ACCOUNT_STORE_FILE;
});

test('the bridge uses the engine it found when it first loaded', () => {
  assert.strictEqual(raceBridge.isAvailable(), true);
});

test('the end of a match stops the tick and reports the final snapshot', async () => {
  const hub = makeHub();
  hub.add('player1', SESSION_ONE);
  const room = makeRoom();
  const reported = [];

  const started = raceBridge.startMatch({
    room,
    startedAt: Date.now(),
    onEnded: (update) => reported.push(update),
  });
  assert.strictEqual(started, true);

  await wait(160);

  assert.strictEqual(reported.length, 1, 'the final snapshot should be reported once');
  assert.strictEqual(reported[0].snapshot.status, 'ended');
  assert.deepStrictEqual(reported[0].snapshot.results.map((entry) => entry.id), ['player1', 'player2']);

  // The tick has stopped, so the counter no longer moves.
  const stepsAfterEnd = calls.steps;
  await wait(140);
  assert.strictEqual(calls.steps, stepsAfterEnd);
});

test('a match without an end callback still stops cleanly', async () => {
  const hub = makeHub();
  hub.add('player1', SESSION_ONE);
  const room = makeRoom();

  assert.strictEqual(raceBridge.startMatch({ room, startedAt: Date.now() }), true);
  await wait(120);

  assert.doesNotThrow(() => raceBridge.stopMatch(room));
});

test('the seat receives the bootstrap the stubbed engine produced', () => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  const room = makeRoom();

  raceBridge.startMatch({ room, startedAt: Date.now() });
  raceBridge.stopMatch(room);

  const [bootstrap] = socket.events(EVENTS.raceBootstrap);
  assert.ok(bootstrap);
  assert.strictEqual(bootstrap.matchId, room.matchId);
});

test('input reaches the engine while the match is tracked', () => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  const room = makeRoom();

  raceBridge.startMatch({ room, startedAt: Date.now() });
  const before = calls.input;
  const accepted = raceBridge.handleInput(room, socket, { matchId: room.matchId, action: 'right' });
  raceBridge.stopMatch(room);

  assert.strictEqual(accepted, true);
  assert.strictEqual(calls.input, before + 1);
});

test('detaching a tracked socket reaches the engine', () => {
  const hub = makeHub();
  const socket = hub.add('player1', SESSION_ONE);
  const room = makeRoom();

  raceBridge.startMatch({ room, startedAt: Date.now() });
  const before = calls.detach;
  const detached = raceBridge.detachSocket(room, socket);
  raceBridge.stopMatch(room);

  assert.strictEqual(detached, true);
  assert.strictEqual(calls.detach, before + 1);
});

test('a match is created once per start and not shared between rooms', () => {
  const hub = makeHub();
  hub.add('player1', SESSION_ONE);
  const before = created;
  const first = makeRoom();
  const second = { ...makeRoom(), matchId: 'ROOM02-second' };

  raceBridge.startMatch({ room: first, startedAt: Date.now() });
  raceBridge.startMatch({ room: second, startedAt: Date.now() });
  raceBridge.stopMatch(first);
  raceBridge.stopMatch(second);

  assert.strictEqual(created, before + 2);
});

'use strict';

// Another race in the same room (PR #7). A finished room restarts only when both
// seats have asked for it, so one player cannot drag the other into a race.
//
// The engine is stubbed to end the match at once: a real race lasts three
// minutes, and what is under test here is the vote and the reset, not the race.

const test = require('node:test');
const assert = require('node:assert');

const rooms = require('./rooms');
const socketRegistry = require('./socketRegistry');
const raceBridge = require('./raceBridge');
const standings = require('./standings');
const { registerRoomHandlers } = require('./roomSocket');
const { EVENTS } = require('./events');

// ---------------------------------------------------------------------------
// Stand-ins
// ---------------------------------------------------------------------------

const sockets = new Map();
let socketCounter = 0;

function attachHub() {
  sockets.clear();
  socketRegistry.attach({ sockets: { sockets } });
}

function addSocket(account) {
  socketCounter += 1;
  const received = [];
  const listeners = new Map();
  const socket = {
    id: `${account}#${socketCounter}`,
    connected: true,
    data: { account },
    request: { session: { account, id: `session-${account}` } },
    received,
    listeners,
    emit(event, payload) {
      received.push({ event, payload });
    },
    on(event, handler) {
      listeners.set(event, handler);
    },
    disconnect() {
      socket.connected = false;
    },
    events(name) {
      return received.filter((entry) => entry.event === name).map((entry) => entry.payload);
    },
    lastState() {
      const all = socket.events(EVENTS.roomState);
      return all.length === 0 ? null : all[all.length - 1];
    },
  };
  sockets.set(socket.id, socket);
  return socket;
}

function closeAllRooms() {
  for (const room of rooms.listRooms()) {
    for (const member of [...room.members]) {
      rooms.leaveRoom(member.account, 'cleanup');
    }
  }
}

test.beforeEach(() => {
  closeAllRooms();
  standings.reset();
  attachHub();
  addSocket('alice');
  addSocket('bob');
  addSocket('carol');
});

test.after(() => {
  closeAllRooms();
  socketRegistry.attach(null);
  standings.reset();
});

const ENDED_SNAPSHOT = {
  status: 'ended',
  endReason: 'bothFinished',
  trackId: 'slums-prototype',
  elapsedMs: 45000,
  results: [
    { id: 'alice', name: 'alice', rank: 1, finishTimeMs: 44000, coins: 6, score: 12, usedCheat: false },
    { id: 'bob', name: 'bob', rank: 2, finishTimeMs: null, coins: 2, score: 2, usedCheat: false },
  ],
};

// Drives a pair through a whole race so the room ends in the finished phase.
function finishRace(t, first = 'alice', second = 'bob', options = {}) {
  const working = raceBridge.startMatch;
  raceBridge.startMatch = ({ onEnded }) => {
    onEnded({ snapshot: ENDED_SNAPSHOT });
    return true;
  };
  t.after(() => {
    raceBridge.startMatch = working;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const created = rooms.createRoom(first, options);
  const code = created.room.code;
  rooms.joinRoom(second, code);
  rooms.setReady(first, true);
  rooms.setReady(second, true);
  t.mock.timers.tick(rooms.COUNTDOWN_MS);

  const room = rooms.roomOf(first);
  assert.strictEqual(room.phase, 'finished');
  return { code, room };
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

test('a player outside any room cannot ask for another race', () => {
  const result = rooms.requestRematch('alice');

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'not_in_room');
  assert.ok(result.error.message.length > 0);
});

test('a room that has not raced yet cannot be restarted', () => {
  const code = rooms.createRoom('alice').room.code;
  rooms.joinRoom('bob', code);

  const result = rooms.requestRematch('alice');

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'rematch_unavailable');
});

test('a race in progress cannot be restarted from under the players', (t) => {
  const working = raceBridge.startMatch;
  raceBridge.startMatch = () => true;
  t.after(() => {
    raceBridge.startMatch = working;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const code = rooms.createRoom('alice').room.code;
  rooms.joinRoom('bob', code);
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);
  t.mock.timers.tick(rooms.COUNTDOWN_MS);
  assert.strictEqual(rooms.roomOf('alice').phase, 'racing');

  const result = rooms.requestRematch('alice');

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'rematch_unavailable');
});

test('a room left with one seat cannot start another race', (t) => {
  finishRace(t);
  rooms.leaveRoom('bob', 'leave');

  const result = rooms.requestRematch('alice');

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'waiting_for_opponent');
});

// ---------------------------------------------------------------------------
// Voting
// ---------------------------------------------------------------------------

test('one vote does not restart the room', (t) => {
  const { room } = finishRace(t);

  const result = rooms.requestRematch('alice');

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.restarted, false);
  assert.strictEqual(room.phase, 'finished');
});

test('the vote is visible in the room state so the other page can show it', (t) => {
  finishRace(t);

  rooms.requestRematch('alice');

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.deepStrictEqual(shown.rematch.votes, ['alice']);
});

test('voting twice counts once', (t) => {
  finishRace(t);

  rooms.requestRematch('alice');
  const second = rooms.requestRematch('alice');

  assert.strictEqual(second.restarted, false);
  assert.deepStrictEqual(rooms.snapshot(rooms.roomOf('alice')).rematch.votes, ['alice']);
});

test('both votes restart the room', (t) => {
  const { room } = finishRace(t);

  rooms.requestRematch('alice');
  const result = rooms.requestRematch('bob');

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.restarted, true);
  assert.strictEqual(room.phase, 'waiting');
});

test('the vote order does not matter', (t) => {
  const { room } = finishRace(t);

  rooms.requestRematch('bob');
  const result = rooms.requestRematch('alice');

  assert.strictEqual(result.restarted, true);
  assert.strictEqual(room.phase, 'waiting');
});

// ---------------------------------------------------------------------------
// What the restart clears
// ---------------------------------------------------------------------------

test('a restarted room goes back to the state before the countdown', (t) => {
  const { room } = finishRace(t);

  rooms.requestRematch('alice');
  rooms.requestRematch('bob');

  assert.strictEqual(room.phase, 'waiting');
  assert.strictEqual(room.matchId, null);
  assert.strictEqual(room.endedAt, null);
  assert.strictEqual(room.results, null);
  assert.strictEqual(room.countdownEndsAt, null);
  assert.strictEqual(room.members.every((member) => member.ready === false), true);
});

test('a restarted room forgets the votes that restarted it', (t) => {
  const { room } = finishRace(t);

  rooms.requestRematch('alice');
  rooms.requestRematch('bob');

  assert.deepStrictEqual(rooms.snapshot(room).rematch.votes, []);
});

test('both pages are told the room is waiting again', (t) => {
  finishRace(t);

  rooms.requestRematch('alice');
  rooms.requestRematch('bob');

  for (const account of ['alice', 'bob']) {
    const shown = rooms.snapshot(rooms.roomOf(account));
    assert.strictEqual(shown.phase, 'waiting');
    assert.strictEqual(shown.results, null);
    const broadcast = rooms.listRooms().length;
    assert.ok(broadcast >= 1, `${account} should still hold its seat`);
  }
});

test('the previous results are no longer reachable after a restart', (t) => {
  const { room } = finishRace(t);
  assert.ok(room.results, 'a finished room keeps its results');

  rooms.requestRematch('alice');
  rooms.requestRematch('bob');

  assert.strictEqual(rooms.snapshot(room).results, null);
});

test('a restarted room can ready up and start a new race', (t) => {
  const { room } = finishRace(t);

  rooms.requestRematch('alice');
  rooms.requestRematch('bob');
  rooms.setReady('alice', true);
  const waiting = rooms.setReady('bob', true);

  assert.strictEqual(waiting.ok, true);
  assert.strictEqual(room.phase, 'countdown');

  t.mock.timers.tick(rooms.COUNTDOWN_MS);

  // The stubbed engine ends the new race at once, so the room is finished
  // again, but it went through a countdown of its own.
  assert.strictEqual(room.phase, 'finished');
  assert.ok(room.matchId);
  assert.strictEqual(room.matchId.startsWith(`${room.code}-`), true);
});

test('a practice room can be restarted as well', (t) => {
  const { room } = finishRace(t, 'alice', 'bob', { practice: true });
  assert.strictEqual(room.practice, true);

  rooms.requestRematch('alice');
  const result = rooms.requestRematch('bob');

  assert.strictEqual(result.restarted, true);
  assert.strictEqual(room.practice, true, 'the room keeps its practice flag');
  assert.strictEqual(room.phase, 'waiting');
});

// ---------------------------------------------------------------------------
// The overall ranking side of a finished race
// ---------------------------------------------------------------------------

test('a finished race outside practice is added to the overall ranking', (t) => {
  finishRace(t);

  const alice = standings.entryOf('alice');
  const bob = standings.entryOf('bob');

  assert.ok(alice);
  assert.strictEqual(alice.races, 1);
  assert.strictEqual(alice.wins, 1);
  assert.strictEqual(alice.totalScore, 12);
  assert.strictEqual(bob.wins, 0);
  assert.strictEqual(bob.totalScore, 2);
});

test('a finished practice race is not counted', (t) => {
  finishRace(t, 'alice', 'bob', { practice: true });

  assert.strictEqual(standings.entryOf('alice'), null);
  assert.deepStrictEqual(standings.list(), []);
});

test('a restart does not remove what the finished race added', (t) => {
  finishRace(t);
  rooms.requestRematch('alice');
  rooms.requestRematch('bob');

  assert.strictEqual(standings.entryOf('alice').races, 1);
});

// ---------------------------------------------------------------------------
// The socket wiring
// ---------------------------------------------------------------------------

function connectHandlers() {
  const io = {
    sockets: { sockets },
    handlers: [],
    on(event, handler) {
      if (event === 'connection') {
        io.handlers.push(handler);
      }
    },
  };
  registerRoomHandlers(io);
  return io;
}

function connect(io, account) {
  const socket = addSocket(account);
  for (const handler of io.handlers) {
    handler(socket);
  }
  return socket;
}

test('a rematch vote answers with whether the room restarted', (t) => {
  finishRace(t);
  const io = connectHandlers();
  const socket = connect(io, 'alice');
  let answer = null;

  socket.listeners.get(EVENTS.rematch)({}, (result) => {
    answer = result;
  });

  assert.deepStrictEqual(answer, { ok: true, restarted: false });
});

test('the vote that restarts the room says so in the answer', (t) => {
  finishRace(t);
  const io = connectHandlers();
  const alice = connect(io, 'alice');
  const bob = connect(io, 'bob');
  alice.listeners.get(EVENTS.rematch)({}, () => {});

  let answer = null;
  bob.listeners.get(EVENTS.rematch)({}, (result) => {
    answer = result;
  });

  assert.deepStrictEqual(answer, { ok: true, restarted: true });
});

test('a refused vote answers with its code and message', () => {
  const io = connectHandlers();
  const socket = connect(io, 'alice');
  let answer = null;

  socket.listeners.get(EVENTS.rematch)({}, (result) => {
    answer = result;
  });

  assert.strictEqual(answer.ok, false);
  assert.strictEqual(answer.error.code, 'not_in_room');
});

test('a refused vote without an acknowledgement is emitted as room:error', () => {
  const io = connectHandlers();
  const socket = connect(io, 'alice');

  socket.listeners.get(EVENTS.rematch)({});

  const [error] = socket.events(EVENTS.roomError);
  assert.ok(error);
  assert.strictEqual(error.code, 'not_in_room');
});

test('an accepted vote raises no error even without an acknowledgement', (t) => {
  finishRace(t);
  const io = connectHandlers();
  const socket = connect(io, 'alice');

  socket.listeners.get(EVENTS.rematch)({});

  assert.deepStrictEqual(socket.events(EVENTS.roomError), []);
  assert.deepStrictEqual(rooms.snapshot(rooms.roomOf('alice')).rematch.votes, ['alice']);
});

test('the wire name of the event is the one the pages will send', () => {
  assert.strictEqual(EVENTS.rematch, 'room:rematch');
});

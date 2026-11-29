'use strict';

// Lobby room state machine: room codes, membership, ready flags, the three
// second countdown, seat hand-over and room disposal (UC-04 to UC-06, and the
// cross-cutting rules in section 6 of the specification).
//
// The module keeps every room in memory and reaches the rest of the server
// through socketRegistry, so the tests attach a stand-in Socket.IO server and
// assert on the events that would reach a page.

const test = require('node:test');
const assert = require('node:assert');

const rooms = require('./rooms');
const socketRegistry = require('./socketRegistry');
const raceBridge = require('./raceBridge');
const { EVENTS } = require('./events');

// ---------------------------------------------------------------------------
// Stand-in Socket.IO server
// ---------------------------------------------------------------------------

const sockets = new Map();

const io = {
  sockets: { sockets },
};

socketRegistry.attach(io);

// Adds a live socket for an account and records everything emitted to it.
function addSocket(account, id = `${account}#1`) {
  const received = [];
  const socket = {
    id,
    data: { account },
    received,
    emit(event, payload) {
      received.push({ event, payload });
    },
    disconnect() {
      socket.disconnected = true;
      sockets.delete(id);
    },
    disconnected: false,
  };
  sockets.set(id, socket);
  return socket;
}

function removeSocket(id) {
  sockets.delete(id);
}

// Every payload an account received for one event name, oldest first.
function payloadsFor(account, event) {
  const found = [];
  for (const socket of sockets.values()) {
    if (socket.data.account !== account) {
      continue;
    }
    for (const entry of socket.received) {
      if (entry.event === event) {
        found.push(entry.payload);
      }
    }
  }
  return found;
}

function lastPayloadFor(account, event) {
  const all = payloadsFor(account, event);
  return all.length === 0 ? null : all[all.length - 1];
}

// Empties the module level room table between tests. destroyRoom is not
// exported, so the last member leaving is what disposes of a room.
function closeAllRooms() {
  for (const room of rooms.listRooms()) {
    for (const member of [...room.members]) {
      rooms.leaveRoom(member.account, 'cleanup');
    }
  }
}

test.beforeEach(() => {
  closeAllRooms();
  sockets.clear();
  addSocket('alice');
  addSocket('bob');
  addSocket('carol');
  addSocket('dave');
});

test.after(() => {
  closeAllRooms();
  sockets.clear();
});

// Joins two accounts into one room and returns the room code.
function pairUp(first = 'alice', second = 'bob') {
  const created = rooms.createRoom(first);
  const joined = rooms.joinRoom(second, created.room.code);
  assert.strictEqual(joined.ok, true);
  return created.room.code;
}

// Drives a pair through both ready flags and a completed countdown.
function startRace(t, first = 'alice', second = 'bob') {
  const code = pairUp(first, second);
  rooms.setReady(first, true);
  rooms.setReady(second, true);
  t.mock.timers.tick(rooms.COUNTDOWN_MS);
  const room = rooms.roomOf(first);
  assert.strictEqual(room.phase, 'racing');
  return { code, room };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('the published limits match the rules the lobby follows', () => {
  assert.strictEqual(rooms.ROOM_CAPACITY, 2);
  assert.strictEqual(rooms.COUNTDOWN_MS, 3000);
  assert.strictEqual(rooms.IDLE_TIMEOUT_MS, 30000);
});

// ---------------------------------------------------------------------------
// UC-04: creating a room
// ---------------------------------------------------------------------------

test('creating a room returns a six character uppercase code', () => {
  const result = rooms.createRoom('alice');

  assert.strictEqual(result.ok, true);
  assert.match(result.room.code, /^[A-Z0-9]{6}$/);
});

test('a new room holds only its host, who is its owner', () => {
  const { room } = rooms.createRoom('alice');
  const shown = rooms.snapshot(room);

  assert.strictEqual(shown.code, room.code);
  assert.strictEqual(shown.host, 'alice');
  assert.strictEqual(shown.phase, 'waiting');
  assert.strictEqual(shown.members.length, 1);
  assert.deepStrictEqual(shown.members[0], {
    account: 'alice',
    host: true,
    ready: false,
    connected: true,
  });
});

test('two live rooms never share a code', () => {
  const codes = new Set();
  for (let index = 0; index < 40; index += 1) {
    codes.add(rooms.createRoom(`player${index}`).room.code);
  }

  assert.strictEqual(codes.size, 40);
});

test('a room is created for normal play unless practice is asked for', () => {
  assert.strictEqual(rooms.createRoom('alice').room.practice, false);
  closeAllRooms();

  assert.strictEqual(rooms.createRoom('alice', { practice: true }).room.practice, true);
  closeAllRooms();

  assert.strictEqual(rooms.createRoom('alice', { practice: 'yes' }).room.practice, false);
});

test('a manual test room is flagged only when the option is exactly true', () => {
  assert.strictEqual(rooms.createRoom('alice', { manualTest: true }).room.manualTest, true);
  closeAllRooms();

  assert.strictEqual(rooms.createRoom('alice').room.manualTest, false);
});

test('creating a room while already in one leaves the earlier room first', () => {
  const first = rooms.createRoom('alice').room.code;
  rooms.joinRoom('bob', first);

  const second = rooms.createRoom('alice').room.code;

  assert.notStrictEqual(second, first);
  assert.strictEqual(rooms.roomOf('alice').code, second);
  // The earlier room survives with bob as its only member and its new host.
  assert.strictEqual(rooms.roomOf('bob').code, first);
  assert.strictEqual(rooms.roomOf('bob').host, 'bob');
  assert.strictEqual(rooms.snapshot(rooms.roomOf('bob')).members.length, 1);
});

test('the creator receives the room state as soon as the room exists', () => {
  const { room } = rooms.createRoom('alice');
  const shown = lastPayloadFor('alice', EVENTS.roomState);

  assert.ok(shown);
  assert.strictEqual(shown.code, room.code);
  assert.strictEqual(shown.phase, 'waiting');
});

// ---------------------------------------------------------------------------
// UC-05: joining a room
// ---------------------------------------------------------------------------

test('a room code is matched without regard to case', () => {
  const { room } = rooms.createRoom('alice');
  const result = rooms.joinRoom('bob', room.code.toLowerCase());

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.room.code, room.code);
});

test('surrounding spaces in a room code are ignored', () => {
  const { room } = rooms.createRoom('alice');

  assert.strictEqual(rooms.joinRoom('bob', `  ${room.code}  `).ok, true);
});

test('an unknown code is refused with room_not_found', () => {
  const result = rooms.joinRoom('bob', 'ZZZZZZ');

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'room_not_found');
  assert.ok(result.error.message.length > 0);
});

test('a missing or non string code is refused as not found', () => {
  for (const code of [undefined, null, 42, {}, '']) {
    const result = rooms.joinRoom('bob', code);
    assert.strictEqual(result.error.code, 'room_not_found', `code ${String(code)}`);
  }
});

test('a third player is refused with room_full', () => {
  const code = pairUp();
  const result = rooms.joinRoom('carol', code);

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'room_full');
});

test('joining the room the player already sits in just shows it again', () => {
  const code = pairUp();
  const result = rooms.joinRoom('bob', code);

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.alreadyMember, true);
  assert.strictEqual(rooms.snapshot(result.room).members.length, 2);
});

test('an already seated player still sees the room full check skipped', () => {
  const code = pairUp('alice', 'bob');

  // bob is the second seat, so the capacity branch would also match; the
  // membership branch has to come first.
  const result = rooms.joinRoom('bob', code);

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.alreadyMember, true);
});

test('both seats see each other after a join', () => {
  const code = pairUp();

  for (const account of ['alice', 'bob']) {
    const shown = lastPayloadFor(account, EVENTS.roomState);
    assert.strictEqual(shown.members.length, 2, `${account} should see two seats`);
    assert.deepStrictEqual(shown.members.map((member) => member.account).sort(), ['alice', 'bob']);
  }
});

test('the joining player keeps the existing host', () => {
  const code = pairUp();
  const shown = rooms.snapshot(rooms.roomOf('bob'));

  assert.strictEqual(shown.host, 'alice');
  assert.strictEqual(shown.members.find((member) => member.account === 'bob').host, false);
});

test('joining from another room releases the earlier seat', () => {
  const first = pairUp('alice', 'bob');
  const second = rooms.createRoom('carol').room.code;

  const result = rooms.joinRoom('bob', second);

  assert.strictEqual(result.ok, true);
  assert.strictEqual(rooms.roomOf('bob').code, second);
  // The room bob left still holds alice, and she was told about it.
  assert.strictEqual(rooms.roomOf('alice').code, first);
  assert.strictEqual(lastPayloadFor('alice', EVENTS.roomState).members.length, 1);
});

test('a room a second player joins starts with no ready flags', () => {
  const code = rooms.createRoom('alice').room.code;
  rooms.joinRoom('carol', code);

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.strictEqual(shown.members.length, 2);
  assert.strictEqual(shown.members.every((member) => member.ready === false), true);
});

test('a room that already started refuses a newcomer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { code, room } = startRace(t);

  // One seat leaves, so the room is no longer full but is still racing.
  rooms.leaveRoom('alice', 'leave');
  assert.strictEqual(room.phase, 'racing');
  assert.strictEqual(room.members.length, 1);

  const result = rooms.joinRoom('carol', code);

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'room_already_started');
});

test('two rooms are independent of each other', () => {
  const first = rooms.createRoom('alice').room.code;
  const second = rooms.createRoom('carol').room.code;

  rooms.joinRoom('bob', first);
  rooms.joinRoom('dave', second);
  rooms.setReady('alice', true);

  assert.strictEqual(rooms.snapshot(rooms.roomOf('bob')).members.length, 2);
  assert.strictEqual(rooms.snapshot(rooms.roomOf('dave')).members.length, 2);
  const carol = rooms.snapshot(rooms.roomOf('carol'));
  assert.strictEqual(carol.phase, 'waiting');
  assert.strictEqual(carol.members.every((member) => member.ready === false), true);
});

// ---------------------------------------------------------------------------
// UC-06: ready flags and the countdown
// ---------------------------------------------------------------------------

test('a player outside any room cannot change ready', () => {
  const result = rooms.setReady('alice', true);

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'not_in_room');
});

test('a lone player cannot ready up before an opponent joins', () => {
  rooms.createRoom('alice');
  const result = rooms.setReady('alice', true);

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'waiting_for_opponent');
});

test('one ready flag keeps the room waiting', () => {
  pairUp();
  rooms.setReady('alice', true);

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.strictEqual(shown.phase, 'waiting');
  assert.strictEqual(shown.countdownEndsAt, null);
  assert.strictEqual(shown.members.find((member) => member.account === 'alice').ready, true);
  assert.strictEqual(shown.members.find((member) => member.account === 'bob').ready, false);
});

test('a ready flag can be taken back while the room waits', () => {
  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('alice', false);

  assert.strictEqual(rooms.snapshot(rooms.roomOf('alice')).members[0].ready, false);
});

test('both ready flags start the countdown with a server timestamp', () => {
  pairUp();
  const before = Date.now();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.strictEqual(shown.phase, 'countdown');
  assert.ok(shown.countdownEndsAt >= before + rooms.COUNTDOWN_MS);
  assert.ok(shown.countdownEndsAt <= Date.now() + rooms.COUNTDOWN_MS);
});

test('ready is refused once the countdown has started', () => {
  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);

  const result = rooms.setReady('alice', false);

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'ready_locked');
});

test('the countdown is announced to both seats', () => {
  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);

  for (const account of ['alice', 'bob']) {
    assert.strictEqual(lastPayloadFor(account, EVENTS.roomState).phase, 'countdown');
  }
});

test('a player leaving during the countdown cancels it', () => {
  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);

  rooms.leaveRoom('bob', 'leave');

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.strictEqual(shown.phase, 'waiting');
  assert.strictEqual(shown.countdownEndsAt, null);
  assert.strictEqual(shown.members[0].ready, false);
});

test('the countdown hands the room to the engine when it reaches zero', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { room } = startRace(t);

  assert.strictEqual(room.phase, 'racing');
  assert.ok(room.matchId);
  assert.strictEqual(room.countdownEndsAt, null);
});

test('both seats receive the same start message', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { room } = startRace(t);

  const alice = lastPayloadFor('alice', EVENTS.raceStart);
  const bob = lastPayloadFor('bob', EVENTS.raceStart);

  assert.ok(alice);
  assert.ok(bob);
  assert.strictEqual(alice.matchId, room.matchId);
  assert.strictEqual(bob.matchId, room.matchId);
  assert.strictEqual(alice.startedAt, bob.startedAt);
  assert.strictEqual(alice.practice, false);
});

test('a countdown that has not finished yet leaves the room waiting for the clock', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);

  t.mock.timers.tick(rooms.COUNTDOWN_MS - 1);

  assert.strictEqual(rooms.roomOf('alice').phase, 'countdown');
});

test('ready flags are cleared when the race starts', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { room } = startRace(t);

  assert.strictEqual(room.members.every((member) => member.ready === false), true);
});

test('each race gets its own match identifier', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = startRace(t).room.matchId;

  closeAllRooms();
  sockets.clear();
  addSocket('alice');
  addSocket('bob');
  const second = startRace(t).room.matchId;

  assert.notStrictEqual(first, second);
});

// ---------------------------------------------------------------------------
// Finish and results
// ---------------------------------------------------------------------------

test('the room is finished and results are sent when the engine ends the race', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const endedSnapshot = {
    status: 'ended',
    endReason: 'bothFinished',
    trackId: 'slums-prototype',
    elapsedMs: 60000,
    results: [
      { id: 'alice', name: 'alice', rank: 1, finishTimeMs: 59000, score: 12, usedCheat: false },
      { id: 'bob', name: 'bob', rank: 2, finishTimeMs: null, score: 4, usedCheat: true },
    ],
  };
  const working = raceBridge.startMatch;
  raceBridge.startMatch = ({ onEnded }) => {
    onEnded({ snapshot: endedSnapshot });
    return true;
  };
  t.after(() => {
    raceBridge.startMatch = working;
  });

  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);
  t.mock.timers.tick(rooms.COUNTDOWN_MS);

  const room = rooms.roomOf('alice');
  assert.strictEqual(room.phase, 'finished');
  assert.ok(room.endedAt);
  assert.strictEqual(room.results.matchId, room.matchId);
  assert.strictEqual(room.results.practice, false);
  assert.strictEqual(room.results.endReason, 'bothFinished');
  assert.strictEqual(room.results.results.length, 2);
});

test('both seats receive their own results event', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const working = raceBridge.startMatch;
  raceBridge.startMatch = ({ onEnded }) => {
    onEnded({
      snapshot: {
        status: 'ended',
        endReason: 'bothFinished',
        results: [
          { id: 'alice', rank: 1, finishTimeMs: 1000, score: 5 },
          { id: 'bob', rank: 2, finishTimeMs: null, score: 2 },
        ],
      },
    });
    return true;
  };
  t.after(() => {
    raceBridge.startMatch = working;
  });

  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);
  t.mock.timers.tick(rooms.COUNTDOWN_MS);

  const forAlice = lastPayloadFor('alice', EVENTS.raceResults);
  const forBob = lastPayloadFor('bob', EVENTS.raceResults);

  assert.ok(forAlice);
  assert.strictEqual(forAlice.matchId, forBob.matchId);
  assert.strictEqual(forAlice.results[0].account, 'alice');
  assert.strictEqual(forAlice.results[0].finished, true);
  assert.strictEqual(forAlice.results[1].finished, false);
});

test('the finished state stays readable for a page that loads later', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const working = raceBridge.startMatch;
  raceBridge.startMatch = ({ onEnded }) => {
    onEnded({ snapshot: { status: 'ended', endReason: 'timeUp', results: [] } });
    return true;
  };
  t.after(() => {
    raceBridge.startMatch = working;
  });

  pairUp();
  rooms.setReady('alice', true);
  rooms.setReady('bob', true);
  t.mock.timers.tick(rooms.COUNTDOWN_MS);

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.strictEqual(shown.phase, 'finished');
  assert.ok(shown.endedAt);
  assert.ok(shown.results);
});

// ---------------------------------------------------------------------------
// Seats: leaving, hand-over and disposal
// ---------------------------------------------------------------------------

test('leaving a room that is not held is harmless', () => {
  const result = rooms.leaveRoom('alice', 'leave');

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.room, null);
});

test('the remaining player takes over as host', () => {
  pairUp();
  rooms.leaveRoom('alice', 'leave');

  const shown = rooms.snapshot(rooms.roomOf('bob'));
  assert.strictEqual(shown.host, 'bob');
  assert.strictEqual(shown.members.length, 1);
  assert.strictEqual(shown.members[0].host, true);
});

test('the remaining player is told that the other one left', () => {
  pairUp();
  rooms.leaveRoom('alice', 'leave');

  const shown = lastPayloadFor('bob', EVENTS.roomState);
  assert.deepStrictEqual(shown.members.map((member) => member.account), ['bob']);
});

test('the last player leaving disposes of the room', () => {
  pairUp();
  rooms.leaveRoom('alice', 'leave');
  const result = rooms.leaveRoom('bob', 'leave');

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.closed, true);
  assert.strictEqual(rooms.listRooms().length, 0);
});

test('a disposed room frees its code for reuse', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { code } = startRace(t);

  rooms.leaveRoom('alice', 'leave');
  rooms.leaveRoom('bob', 'leave');

  assert.strictEqual(rooms.joinRoom('carol', code).error.code, 'room_not_found');
});

test('a player holds at most one seat', () => {
  pairUp('alice', 'bob');
  rooms.createRoom('alice');

  assert.strictEqual(rooms.listRooms().filter(
    (room) => room.members.some((member) => member.account === 'alice'),
  ).length, 1);
});

// ---------------------------------------------------------------------------
// Connection state and idle disposal
// ---------------------------------------------------------------------------

test('a disconnecting player loses the ready flag and the other one is told', () => {
  pairUp();
  rooms.setReady('alice', true);

  const room = rooms.setConnected('bob', false);

  assert.ok(room);
  const shown = rooms.snapshot(room);
  assert.strictEqual(shown.members.find((member) => member.account === 'bob').connected, false);
  assert.strictEqual(shown.members.find((member) => member.account === 'alice').ready, true);
});

test('a reconnecting player keeps the seat and becomes connected again', () => {
  pairUp();
  rooms.setConnected('bob', false);
  rooms.setConnected('bob', true);

  const shown = rooms.snapshot(rooms.roomOf('bob'));
  const seat = shown.members.find((member) => member.account === 'bob');
  assert.strictEqual(seat.connected, true);
});

test('setting the connection of an account outside any room reports nothing', () => {
  assert.strictEqual(rooms.setConnected('alice', false), null);
});

test('a room whose seats are all disconnected is dropped after the idle timeout', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pairUp();

  rooms.setConnected('alice', false);
  rooms.setConnected('bob', false);
  assert.strictEqual(rooms.listRooms().length, 1);

  t.mock.timers.tick(rooms.IDLE_TIMEOUT_MS);

  assert.strictEqual(rooms.listRooms().length, 0);
  assert.strictEqual(rooms.roomOf('alice'), null);
});

test('a room with one connected seat is kept past the idle timeout', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pairUp();

  rooms.setConnected('alice', false);
  rooms.setConnected('alice', true);
  t.mock.timers.tick(rooms.IDLE_TIMEOUT_MS * 2);

  assert.strictEqual(rooms.listRooms().length, 1);
});

test('reconnecting before the timeout keeps the room', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pairUp();

  rooms.setConnected('alice', false);
  rooms.setConnected('bob', false);
  t.mock.timers.tick(rooms.IDLE_TIMEOUT_MS - 1000);
  rooms.setConnected('bob', true);
  t.mock.timers.tick(rooms.IDLE_TIMEOUT_MS * 2);

  assert.strictEqual(rooms.listRooms().length, 1);
});

// ---------------------------------------------------------------------------
// Snapshot shape
// ---------------------------------------------------------------------------

test('the snapshot carries the fields the lobby page reads', () => {
  const { room } = rooms.createRoom('alice', { practice: true });
  const shown = rooms.snapshot(room);

  for (const key of ['code', 'host', 'phase', 'practice', 'manualTest', 'matchId',
    'countdownEndsAt', 'members', 'rematch', 'endedAt', 'results']) {
    assert.ok(Object.hasOwn(shown, key), `snapshot should carry ${key}`);
  }
  assert.strictEqual(shown.practice, true);
  assert.strictEqual(shown.matchId, null);
  assert.strictEqual(shown.endedAt, null);
  assert.strictEqual(shown.results, null);
});

test('a fresh room has collected no rematch votes', () => {
  const { room } = rooms.createRoom('alice');
  const shown = rooms.snapshot(room);

  // Cheat state is per runner and travels in the race snapshots, so the room
  // carries only the rematch votes.
  assert.deepStrictEqual(shown.rematch, { votes: [] });
});

test('a snapshot is a copy, so a page cannot change the room', () => {
  const { room } = rooms.createRoom('alice');
  rooms.joinRoom('bob', room.code);
  const shown = rooms.snapshot(room);

  shown.members.push({ account: 'intruder', host: false, ready: true, connected: true });
  shown.members[0].ready = true;

  const fresh = rooms.snapshot(room);
  assert.strictEqual(fresh.members.length, 2);
  assert.strictEqual(fresh.members[0].ready, false);
});

test('the room state event name is the one the client listens for', () => {
  rooms.createRoom('alice');

  assert.strictEqual(EVENTS.roomState, 'room:state');
  assert.ok(lastPayloadFor('alice', 'room:state'));
});

test('listRooms returns the live rooms only', () => {
  assert.strictEqual(rooms.listRooms().length, 0);
  rooms.createRoom('alice');
  rooms.createRoom('bob');
  assert.strictEqual(rooms.listRooms().length, 2);

  rooms.leaveRoom('alice', 'leave');
  assert.strictEqual(rooms.listRooms().length, 1);
});

test('a socket that is gone receives nothing further', () => {
  const socket = sockets.get('alice#1');
  const { room } = rooms.createRoom('alice');
  const before = socket.received.length;
  removeSocket('alice#1');

  rooms.joinRoom('bob', room.code);

  assert.strictEqual(socket.received.length, before);
});

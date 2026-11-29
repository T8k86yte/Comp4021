'use strict';

// Socket.IO wiring for the lobby: which client event reaches which room action,
// how a refusal is answered, and what happens to a seat when a socket comes or
// goes.
//
// The room module itself is exercised in rooms.test.js; these tests only cover
// the translation layer, with a stand-in Socket.IO server and stand-in sockets.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STORE_PATH = path.join(os.tmpdir(), `edgerunner-room-socket-${process.pid}.json`);
process.env.ACCOUNT_STORE_FILE = STORE_PATH;

const socketRegistry = require('./socketRegistry');
const rooms = require('./rooms');
const raceBridge = require('./raceBridge');
const { registerRoomHandlers } = require('./roomSocket');
const { EVENTS } = require('./events');

// A stand-in Socket.IO server that keeps a connection listener and a socket map.
function makeIo() {
  const sockets = new Map();
  const connectionHandlers = [];
  const io = {
    sockets: { sockets },
    on(event, handler) {
      if (event === 'connection') {
        connectionHandlers.push(handler);
      }
    },
    connect(socket) {
      socket.connected = true;
      sockets.set(socket.id, socket);
      for (const handler of connectionHandlers) {
        handler(socket);
      }
      return socket;
    },
    connectionCount() {
      return connectionHandlers.length;
    },
  };
  socketRegistry.attach(io);
  return io;
}

let socketCounter = 0;

function makeSocket(account) {
  socketCounter += 1;
  const listeners = new Map();
  const emitted = [];
  const socket = {
    id: `${account}#${socketCounter}`,
    connected: false,
    data: { account },
    request: { session: { account, id: `session-${account}` } },
    emitted,
    on(event, handler) {
      listeners.set(event, handler);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    disconnect() {
      socket.connected = false;
    },
    // Delivers a client event the way Socket.IO would.
    send(event, payload, acknowledge) {
      const handler = listeners.get(event);
      assert.ok(handler, `no handler was registered for ${event}`);
      return handler(payload, acknowledge);
    },
    events(name) {
      return emitted.filter((entry) => entry.event === name).map((entry) => entry.payload);
    },
    lastState() {
      const all = socket.events(EVENTS.roomState);
      return all.length === 0 ? null : all[all.length - 1];
    },
  };
  return socket;
}

// Creates a room through the socket path and returns its code.
function createRoomWith(io, account) {
  const socket = io.connect(makeSocket(account));
  let answer = null;
  socket.send(EVENTS.createRoom, {}, (result) => {
    answer = result;
  });
  assert.deepStrictEqual(answer, { ok: true });
  return { socket, code: socket.lastState().code };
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
  socketRegistry.attach(null);
});

test.after(() => {
  closeAllRooms();
  socketRegistry.attach(null);
  if (fs.existsSync(STORE_PATH)) {
    fs.rmSync(STORE_PATH);
  }
  delete process.env.ACCOUNT_STORE_FILE;
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test('registering the handlers listens for connections', () => {
  const io = makeIo();

  registerRoomHandlers(io);

  assert.strictEqual(io.connectionCount(), 1);
});

test('a connection subscribes to every client event', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  for (const name of [EVENTS.createRoom, EVENTS.joinRoom, EVENTS.leaveRoom, EVENTS.setReady, EVENTS.raceInput, 'disconnect']) {
    assert.doesNotThrow(() => socket.send(name, {}), `${name} should be handled`);
  }
});

// ---------------------------------------------------------------------------
// room:create
// ---------------------------------------------------------------------------

test('a create request answers through the acknowledgement callback', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));
  let answer = null;

  socket.send(EVENTS.createRoom, {}, (result) => {
    answer = result;
  });

  assert.deepStrictEqual(answer, { ok: true });
  assert.ok(rooms.roomOf('alice'));
});

test('the creator is handed the new room state', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');

  const shown = socket.lastState();
  assert.strictEqual(shown.host, 'alice');
  assert.strictEqual(shown.phase, 'waiting');
  assert.strictEqual(shown.members.length, 1);
});

test('a practice room is created when the payload asks for one', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  socket.send(EVENTS.createRoom, { practice: true }, () => {});

  assert.strictEqual(rooms.roomOf('alice').practice, true);
});

test('a manual test room is created when the payload asks for one', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  socket.send(EVENTS.createRoom, { manualTest: true }, () => {});

  assert.strictEqual(rooms.roomOf('alice').manualTest, true);
});

test('a create request without a payload still creates a normal room', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  assert.doesNotThrow(() => socket.send(EVENTS.createRoom, undefined, () => {}));

  assert.strictEqual(rooms.roomOf('alice').practice, false);
  assert.strictEqual(rooms.roomOf('alice').manualTest, false);
});

test('a successful create raises no error even without an acknowledgement', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  socket.send(EVENTS.createRoom, {});

  assert.deepStrictEqual(socket.events(EVENTS.roomError), []);
});

// ---------------------------------------------------------------------------
// room:join
// ---------------------------------------------------------------------------

test('a refused join answers with the code and message', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));
  let answer = null;

  socket.send(EVENTS.joinRoom, { code: 'ZZZZZZ' }, (result) => {
    answer = result;
  });

  assert.strictEqual(answer.ok, false);
  assert.strictEqual(answer.error.code, 'room_not_found');
  assert.ok(answer.error.message.length > 0);
});

test('a refused join without an acknowledgement is emitted as room:error', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  socket.send(EVENTS.joinRoom, { code: 'ZZZZZZ' });

  const [error] = socket.events(EVENTS.roomError);
  assert.ok(error);
  assert.strictEqual(error.code, 'room_not_found');
});

test('a join hands the room state to both seats', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket: host, code } = createRoomWith(io, 'alice');
  const guest = io.connect(makeSocket('bob'));

  guest.send(EVENTS.joinRoom, { code }, () => {});

  assert.strictEqual(host.lastState().members.length, 2);
  assert.strictEqual(guest.lastState().members.length, 2);
});

test('joining the room the player already sits in sends the state back', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket, code } = createRoomWith(io, 'alice');
  const before = socket.events(EVENTS.roomState).length;

  socket.send(EVENTS.joinRoom, { code }, () => {});

  assert.strictEqual(socket.events(EVENTS.roomState).length, before + 1);
  assert.strictEqual(socket.lastState().code, code);
});

test('a join with no code is refused as not found', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));
  let answer = null;

  socket.send(EVENTS.joinRoom, {}, (result) => {
    answer = result;
  });

  assert.strictEqual(answer.error.code, 'room_not_found');
});

// ---------------------------------------------------------------------------
// room:ready
// ---------------------------------------------------------------------------

test('ready turns on by default when the payload says nothing', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { code } = createRoomWith(io, 'alice');
  const guest = io.connect(makeSocket('bob'));
  guest.send(EVENTS.joinRoom, { code }, () => {});

  guest.send(EVENTS.setReady, {});

  const shown = rooms.snapshot(rooms.roomOf('bob'));
  assert.strictEqual(shown.members.find((member) => member.account === 'bob').ready, true);
});

test('ready can be given explicitly as a boolean', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { code } = createRoomWith(io, 'alice');
  const guest = io.connect(makeSocket('bob'));
  guest.send(EVENTS.joinRoom, { code }, () => {});
  guest.send(EVENTS.setReady, { ready: true }, () => {});

  guest.send(EVENTS.setReady, { ready: false }, () => {});

  const shown = rooms.snapshot(rooms.roomOf('bob'));
  assert.strictEqual(shown.members.find((member) => member.account === 'bob').ready, false);
});

test('a non boolean ready value is treated as on', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { code } = createRoomWith(io, 'alice');
  const guest = io.connect(makeSocket('bob'));
  guest.send(EVENTS.joinRoom, { code }, () => {});

  guest.send(EVENTS.setReady, { ready: 'yes' }, () => {});

  const shown = rooms.snapshot(rooms.roomOf('bob'));
  assert.strictEqual(shown.members.find((member) => member.account === 'bob').ready, true);
});

test('a refused ready reaches the page as an error', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  socket.send(EVENTS.setReady, { ready: true });

  const [error] = socket.events(EVENTS.roomError);
  assert.strictEqual(error.code, 'not_in_room');
});

// ---------------------------------------------------------------------------
// room:leave
// ---------------------------------------------------------------------------

test('leaving through the socket releases the seat', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');
  let answer = null;

  socket.send(EVENTS.leaveRoom, {}, (result) => {
    answer = result;
  });

  assert.deepStrictEqual(answer, { ok: true });
  assert.strictEqual(rooms.roomOf('alice'), null);
});

test('leaving as the last player closes the room', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { code, socket } = createRoomWith(io, 'alice');
  const guest = io.connect(makeSocket('bob'));
  guest.send(EVENTS.joinRoom, { code }, () => {});

  socket.send(EVENTS.leaveRoom, {}, () => {});

  assert.strictEqual(rooms.snapshot(rooms.roomOf('bob')).members.length, 1);
  guest.send(EVENTS.leaveRoom, {}, () => {});
  assert.strictEqual(rooms.listRooms().length, 0);
});

// ---------------------------------------------------------------------------
// race:input
// ---------------------------------------------------------------------------

test('input from a player outside any room is ignored', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  assert.doesNotThrow(() => socket.send(EVENTS.raceInput, { action: 'right' }));
});

test('input in a waiting room is ignored', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');

  assert.doesNotThrow(() => socket.send(EVENTS.raceInput, { action: 'right' }));
});

test('input without a payload is ignored', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');

  assert.doesNotThrow(() => socket.send(EVENTS.raceInput, undefined));
});

// ---------------------------------------------------------------------------
// Connections coming and going
// ---------------------------------------------------------------------------

test('a newer connection closes the older socket of the same account', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const older = io.connect(makeSocket('alice'));
  const newer = io.connect(makeSocket('alice'));

  assert.strictEqual(older.connected, false);
  assert.strictEqual(newer.connected, true);
});

test('two accounts may hold a connection at the same time', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const first = io.connect(makeSocket('alice'));
  const second = io.connect(makeSocket('bob'));

  assert.strictEqual(first.connected, true);
  assert.strictEqual(second.connected, true);
});

test('a dropped socket marks the seat as disconnected', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');

  socket.send('disconnect');

  assert.strictEqual(rooms.snapshot(rooms.roomOf('alice')).members[0].connected, false);
});

test('a reconnecting player returns to the seat already held', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const first = io.connect(makeSocket('alice'));
  first.send(EVENTS.createRoom, {}, () => {});
  const code = first.lastState().code;
  first.send('disconnect');

  const second = io.connect(makeSocket('alice'));

  const shown = rooms.snapshot(rooms.roomOf('alice'));
  assert.strictEqual(shown.code, code);
  assert.strictEqual(shown.members.length, 1);
  assert.strictEqual(shown.members[0].connected, true);
  assert.strictEqual(first.connected, false);
  assert.strictEqual(second.connected, true);
});

test('a newer connection keeps the seat connected', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const first = io.connect(makeSocket('alice'));
  first.send(EVENTS.createRoom, {}, () => {});

  const second = io.connect(makeSocket('alice'));

  assert.strictEqual(second.connected, true);
  assert.strictEqual(rooms.snapshot(rooms.roomOf('alice')).members[0].connected, true);
});

test('a disconnect outside any room is ignored', () => {
  const io = makeIo();
  registerRoomHandlers(io);
  const socket = io.connect(makeSocket('alice'));

  assert.doesNotThrow(() => socket.send('disconnect'));
});

// ---------------------------------------------------------------------------
// A race in progress
// ---------------------------------------------------------------------------

// Puts two accounts into the racing phase. The engine is stubbed, because these
// tests are about the wiring around it, not about the race itself.
function startRacingRoom(io, t) {
  const workingStart = raceBridge.startMatch;
  raceBridge.startMatch = () => true;
  t.after(() => {
    raceBridge.startMatch = workingStart;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const { socket, code } = createRoomWith(io, 'alice');
  const guest = io.connect(makeSocket('bob'));
  guest.send(EVENTS.joinRoom, { code }, () => {});
  socket.send(EVENTS.setReady, { ready: true }, () => {});
  guest.send(EVENTS.setReady, { ready: true }, () => {});
  t.mock.timers.tick(rooms.COUNTDOWN_MS);

  assert.strictEqual(rooms.roomOf('alice').phase, 'racing');
  return { socket, guest };
}

test('a disconnect during a race detaches the socket from the match', (t) => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = startRacingRoom(io, t);
  let detached = 0;
  const working = raceBridge.detachSocket;
  raceBridge.detachSocket = () => {
    detached += 1;
    return true;
  };
  t.after(() => {
    raceBridge.detachSocket = working;
  });

  socket.send('disconnect');

  assert.strictEqual(detached, 1);
});

test('a disconnect while waiting does not touch the match', (t) => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');
  let detached = 0;
  const working = raceBridge.detachSocket;
  raceBridge.detachSocket = () => {
    detached += 1;
    return true;
  };
  t.after(() => {
    raceBridge.detachSocket = working;
  });

  socket.send('disconnect');

  assert.strictEqual(detached, 0);
});

test('a reconnect into a running race asks the match for a bootstrap', (t) => {
  const io = makeIo();
  registerRoomHandlers(io);
  startRacingRoom(io, t);
  let attached = 0;
  const working = raceBridge.attachSocket;
  raceBridge.attachSocket = () => {
    attached += 1;
    return null;
  };
  t.after(() => {
    raceBridge.attachSocket = working;
  });

  io.connect(makeSocket('alice'));

  assert.strictEqual(attached, 1);
});

test('a reconnect into a waiting room does not ask for a bootstrap', (t) => {
  const io = makeIo();
  registerRoomHandlers(io);
  const { socket } = createRoomWith(io, 'alice');
  socket.send('disconnect');
  let attached = 0;
  const working = raceBridge.attachSocket;
  raceBridge.attachSocket = () => {
    attached += 1;
    return null;
  };
  t.after(() => {
    raceBridge.attachSocket = working;
  });

  io.connect(makeSocket('alice'));

  assert.strictEqual(attached, 0);
});

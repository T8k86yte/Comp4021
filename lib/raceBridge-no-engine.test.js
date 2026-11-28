'use strict';

// The bridge is written so the server still starts when the race engine is not
// in this tree: a room reaches the racing phase, but no snapshot is produced.
// That path only runs if the engine cannot be found, so the lookup is made to
// fail here before the bridge is loaded.

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// Refuses to resolve the engine modules, and only when the bridge is the one
// asking, so every other import in this file is untouched.
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, parent, isMain, options) {
  const fromBridge = Boolean(parent && parent.filename && parent.filename.endsWith('raceBridge.js'));
  if (fromBridge && /(^|\/)(room-match|index)$/.test(request)) {
    throw new Error(`Cannot find module '${request}'`);
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

let raceBridge;
let available;
try {
  raceBridge = require('./raceBridge');
  // The engine is looked up lazily, so the lookup has to happen while the
  // resolution is still refusing it.
  available = raceBridge.isAvailable();
} finally {
  Module._resolveFilename = originalResolve;
}

test('the bridge reports the engine as missing', () => {
  assert.strictEqual(available, false);
  // The answer is remembered, so a later call does not look again.
  assert.strictEqual(raceBridge.isAvailable(), false);
});

test('starting a match without an engine reports that nothing was started', () => {
  const room = {
    code: 'NOENGN',
    host: 'player1',
    matchId: 'NOENGN-1',
    practice: false,
    manualTest: false,
    members: [
      { account: 'player1', connected: true },
      { account: 'player2', connected: false },
    ],
  };

  assert.strictEqual(raceBridge.startMatch({ room, startedAt: Date.now() }), false);
});

test('a match that never started cannot be attached to', () => {
  const room = { code: 'NOENGN', matchId: 'NOENGN-2', members: [] };
  const socket = { id: 's1', connected: true, data: { account: 'player1' }, emit() {} };

  assert.strictEqual(raceBridge.attachSocket(room, socket), null);
});

test('a match that never started cannot be detached from', () => {
  const room = { code: 'NOENGN', matchId: 'NOENGN-3', members: [] };
  const socket = { id: 's1', connected: true, data: { account: 'player1' }, emit() {} };

  assert.strictEqual(raceBridge.detachSocket(room, socket), false);
});

test('input without an engine is refused', () => {
  const room = { code: 'NOENGN', matchId: 'NOENGN-4', members: [] };
  const socket = { id: 's1', connected: true, data: { account: 'player1' }, emit() {} };

  assert.strictEqual(raceBridge.handleInput(room, socket, { matchId: 'NOENGN-4', action: 'right' }), false);
});

test('stopping a match without an engine is harmless', () => {
  const room = { code: 'NOENGN', matchId: 'NOENGN-5', members: [] };

  assert.doesNotThrow(() => raceBridge.stopMatch(room));
});

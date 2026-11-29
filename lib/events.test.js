'use strict';

// The event name table shared by the server and both pages. A rename has to
// happen here, so these assertions pin the wire names the pages already listen
// for.

const test = require('node:test');
const assert = require('node:assert');

const { EVENTS } = require('./events');

test('every event the lobby protocol uses has a name', () => {
  assert.deepStrictEqual(Object.keys(EVENTS).sort(), [
    'createRoom',
    'joinRoom',
    'leaveRoom',
    'raceBootstrap',
    'raceInput',
    'raceResults',
    'raceStart',
    'raceUpdate',
    'rematch',
    'roomError',
    'roomState',
    'setReady',
  ]);
});

test('the client to server names are the ones the pages send', () => {
  assert.strictEqual(EVENTS.createRoom, 'room:create');
  assert.strictEqual(EVENTS.joinRoom, 'room:join');
  assert.strictEqual(EVENTS.leaveRoom, 'room:leave');
  assert.strictEqual(EVENTS.setReady, 'room:ready');
  assert.strictEqual(EVENTS.raceInput, 'race:input');
});

test('the server to client names are the ones the pages listen for', () => {
  assert.strictEqual(EVENTS.roomState, 'room:state');
  assert.strictEqual(EVENTS.roomError, 'room:error');
  assert.strictEqual(EVENTS.raceStart, 'race:start');
  assert.strictEqual(EVENTS.raceBootstrap, 'race:bootstrap');
  assert.strictEqual(EVENTS.raceUpdate, 'race:update');
  assert.strictEqual(EVENTS.raceResults, 'race:results');
});

test('no two events share a wire name', () => {
  const names = Object.values(EVENTS);

  assert.strictEqual(new Set(names).size, names.length);
});

test('every name follows the namespace:action form', () => {
  for (const [key, name] of Object.entries(EVENTS)) {
    assert.match(name, /^(room|race):[a-zA-Z]+$/, `${key} should be namespaced`);
  }
});

test('the room events live in the room namespace and the race events in theirs', () => {
  for (const key of ['createRoom', 'joinRoom', 'leaveRoom', 'setReady', 'rematch', 'roomState', 'roomError']) {
    assert.ok(EVENTS[key].startsWith('room:'), key);
  }
  for (const key of ['raceInput', 'raceStart', 'raceBootstrap', 'raceUpdate', 'raceResults']) {
    assert.ok(EVENTS[key].startsWith('race:'), key);
  }
});

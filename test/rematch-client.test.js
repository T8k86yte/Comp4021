'use strict';

// The results panel on the race page: asking for another race in place,
// waiting for the other seat, and leaving the room explicitly.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createRace } = require('../race');
const course = require('../race/full-course.json');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function makeElement() {
  return {
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    style: {},
    children: [],
    listeners: {},
    attributes: {},
    dataset: {},
    addEventListener(event, callback) {
      this.listeners[event] = callback;
    },
    append(child) {
      this.children.push(child);
    },
    replaceChildren() {
      this.children = [];
    },
    scrollIntoView() {},
    focus() {},
    removeAttribute(name) {
      delete this.attributes[name];
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    matches() {
      return false;
    },
    classList: { add() {} },
  };
}

// Loads public/js/game.js against a stand-in document and socket, and returns the
// handles a test needs to drive it.
async function page({ username = 'player1' } = {}) {
  const html = read('public/game.html');
  const elements = new Map(
    [...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [`#${id}`, makeElement()]),
  );
  elements.set('.runner-you', makeElement());
  elements.set('.runner-rival', makeElement());

  const socket = {
    handlers: {},
    sent: [],
    pending: null,
    on(event, callback) {
      socket.handlers[event] = callback;
    },
    emit(event, payload) {
      socket.sent.push({ event, payload });
    },
    timeout(ms) {
      return {
        emit(event, payload, callback) {
          socket.sent.push({ event, payload, ms });
          socket.pending = callback;
        },
      };
    },
  };

  const assigned = [];
  const replaced = [];

  const document = {
    querySelector(selector) {
      const found = elements.get(selector);
      assert.ok(found, `the page asked for an element the markup does not have: ${selector}`);
      return found;
    },
    querySelectorAll() {
      return [];
    },
    createElement() {
      return makeElement();
    },
    addEventListener() {},
  };

  const window = {
    location: {
      assign(url) {
        assigned.push(url);
      },
      replace(url) {
        replaced.push(url);
      },
    },
    addEventListener() {},
    createRaceRenderer: () => ({ draw() {}, isDocking: () => false }),
    createRaceAudio: () => ({ unlock() {}, playEvents() {} }),
    requestAnimationFrame() {},
  };

  const context = vm.createContext({
    window,
    document,
    io: () => socket,
    fetch: async () => ({
      ok: true,
      json: async () => ({ signedIn: true, account: { username } }),
    }),
    performance: { now: () => 0 },
    console,
  });

  vm.runInContext(read('public/js/game.js'), context);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  const matchId = 'ROOM01-test';

  return {
    elements,
    socket,
    assigned,
    replaced,
    // The opening snapshot the server would send.
    start(practice = false) {
      const race = createRace({
        players: [{ id: 'player1' }, { id: 'player2' }],
        track: course,
        practice,
      });
      const snapshot = race.getSnapshot();
      socket.handlers['race:bootstrap']({
        matchId,
        track: course,
        snapshot,
        controls: { owner: 'player1', guest: 'player2', manualTest: false },
      });
      return snapshot;
    },
    // The final snapshot that opens the results panel.
    finish(snapshot) {
      const ended = {
        ...snapshot,
        status: 'ended',
        endReason: 'bothFinished',
        tick: snapshot.tick + 1,
        events: [],
        results: [
          { id: 'player1', name: 'player1', rank: 1, finishTimeMs: 44000, coins: 6, score: 12, stuns: 0, usedCheat: false },
          { id: 'player2', name: 'player2', rank: 2, finishTimeMs: null, coins: 2, score: 2, stuns: 1, usedCheat: false },
        ],
      };
      socket.handlers['race:update']({ matchId, snapshot: ended });
      return ended;
    },
    answer(result) {
      assert.ok(socket.pending, 'no request is waiting for an answer');
      const callback = socket.pending;
      socket.pending = null;
      callback(undefined, result);
    },
    timeOut() {
      assert.ok(socket.pending, 'no request is waiting for an answer');
      const callback = socket.pending;
      socket.pending = null;
      callback(new Error('timeout'));
    },
    lastRequest() {
      return socket.sent[socket.sent.length - 1];
    },
    button() {
      return elements.get('#rematch-button');
    },
    leaveButton() {
      return elements.get('#leave-room-button');
    },
    lobbyLink() {
      return elements.get('#game-lobby-link');
    },
    status() {
      return elements.get('#rematch-status');
    },
    roomState(room) {
      socket.handlers['room:state'](room);
    },
  };
}

// ---------------------------------------------------------------------------
// Opening the panel
// ---------------------------------------------------------------------------

test('the button is disabled until the results are shown', async () => {
  const client = await page();
  client.start();

  assert.strictEqual(client.button().disabled, true);
});

test('the button becomes available when the race ends', async () => {
  const client = await page();
  client.finish(client.start());

  assert.strictEqual(client.button().disabled, false);
  assert.strictEqual(client.button().textContent, 'Race again');
});

test('no waiting message is shown before anything was asked', async () => {
  const client = await page();
  client.finish(client.start());

  assert.strictEqual(client.status().textContent, '');
});

test('the ended page hides the unrelated header shortcut', async () => {
  const client = await page();
  client.finish(client.start());

  assert.strictEqual(client.lobbyLink().hidden, true);
});

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

test('clicking the button asks the room for another race', async () => {
  const client = await page();
  client.finish(client.start());

  client.button().listeners.click();

  assert.strictEqual(client.lastRequest().event, 'room:rematch');
  assert.strictEqual(client.lastRequest().ms, 5000);
});

test('the button shows that the request is on its way', async () => {
  const client = await page();
  client.finish(client.start());

  client.button().listeners.click();

  assert.strictEqual(client.button().textContent, 'Asking…');
});

test('a recorded vote leaves the button waiting for the other player', async () => {
  const client = await page();
  client.finish(client.start());
  client.button().listeners.click();

  client.answer({ ok: true, restarted: false });

  assert.strictEqual(client.button().disabled, true);
  assert.strictEqual(client.button().textContent, 'Waiting for the other player…');
  assert.strictEqual(client.status().textContent, 'Waiting for the other player to ask as well.');
  assert.deepStrictEqual(client.assigned, []);
});

test('a unanimous rematch keeps both pages open for the countdown', async () => {
  const client = await page();
  client.finish(client.start());
  client.button().listeners.click();

  client.answer({ ok: true, restarted: true });

  assert.deepStrictEqual(client.assigned, []);
  assert.strictEqual(client.button().disabled, true);
  assert.strictEqual(client.button().textContent, 'Starting next race…');
  assert.strictEqual(client.status().textContent, 'Both players agreed. The next race is starting…');
});

test('a countdown room update keeps the results page open until the new bootstrap arrives', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({
    code: 'ROOM01',
    phase: 'countdown',
    members: [{ account: 'player1' }, { account: 'player2' }],
    rematch: { votes: [] },
  });

  assert.deepStrictEqual(client.assigned, []);
  assert.strictEqual(client.button().textContent, 'Starting next race…');
  assert.strictEqual(client.status().textContent, 'Both players agreed. The next race is starting…');

  const next = client.start();
  assert.strictEqual(client.elements.get('#results-panel').hidden, true);
  assert.strictEqual(client.button().disabled, true);
  assert.strictEqual(client.elements.get('#game-status').textContent, 'Race live.');
  assert.ok(next);
});

test('a refused request shows the reason and frees the button again', async () => {
  const client = await page();
  client.finish(client.start());
  client.button().listeners.click();

  client.answer({ ok: false, error: { code: 'rematch_unavailable', message: 'Another race can be requested once the current one has ended.' } });

  assert.strictEqual(client.button().disabled, false);
  assert.strictEqual(client.button().textContent, 'Race again');
  assert.strictEqual(
    client.status().textContent,
    'Another race can be requested once the current one has ended.',
  );
});

test('a refusal without a message still says something useful', async () => {
  const client = await page();
  client.finish(client.start());
  client.button().listeners.click();

  client.answer({ ok: false });

  assert.strictEqual(client.status().textContent, 'Another race could not be requested.');
  assert.strictEqual(client.button().disabled, false);
});

test('a request that times out can be retried', async () => {
  const client = await page();
  client.finish(client.start());
  client.button().listeners.click();

  client.timeOut();

  assert.strictEqual(client.button().disabled, false);
  assert.strictEqual(client.button().textContent, 'Race again');
  assert.strictEqual(client.status().textContent, 'The server did not answer. Try again.');
});

test('a click before the race ended does nothing', async () => {
  const client = await page();
  client.start();

  const before = client.socket.sent.length;
  client.button().listeners.click();

  assert.strictEqual(client.socket.sent.length, before);
});

// ---------------------------------------------------------------------------
// The other seat's vote
// ---------------------------------------------------------------------------

test('the page says when the other player asked for another race', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({
    code: 'ROOM01',
    phase: 'finished',
    rematch: { votes: ['player2'] },
  });

  assert.strictEqual(client.status().textContent, 'The other player asked for another race.');
  assert.strictEqual(client.button().disabled, false);
});

test('a vote from the other seat still lets this page ask', async () => {
  const client = await page();
  client.finish(client.start());
  client.roomState({ code: 'ROOM01', phase: 'finished', rematch: { votes: ['player2'] } });

  client.button().listeners.click();

  assert.strictEqual(client.lastRequest().event, 'room:rematch');
});

test('the page shows its own vote as waiting after a room update', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({ code: 'ROOM01', phase: 'finished', rematch: { votes: ['player1'] } });

  assert.strictEqual(client.button().disabled, true);
  assert.strictEqual(client.button().textContent, 'Waiting for the other player…');
});

test('a room update while the race is running shows no waiting message', async () => {
  const client = await page();
  client.start();

  client.roomState({ code: 'ROOM01', phase: 'racing', rematch: { votes: [] } });

  assert.strictEqual(client.status().textContent, '');
  assert.strictEqual(client.button().disabled, true);
  assert.strictEqual(client.lobbyLink().hidden, false);
});

test('a room update without a rematch block is treated as no votes', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({ code: 'ROOM01', phase: 'finished' });

  assert.strictEqual(client.status().textContent, '');
  assert.strictEqual(client.button().disabled, false);
});

test('a room update with no room is ignored', async () => {
  const client = await page();
  client.finish(client.start());
  const before = client.status().textContent;

  assert.doesNotThrow(() => client.roomState(undefined));
  assert.strictEqual(client.status().textContent, before);
});

// ---------------------------------------------------------------------------
// The restart
// ---------------------------------------------------------------------------

test('an unexpected room reset to waiting still sends this page to the lobby', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({ code: 'ROOM01', phase: 'waiting', rematch: { votes: [] } });

  assert.deepStrictEqual(client.assigned, ['/lobby.html']);
});

test('the rematch button is unavailable after the other player leaves', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({
    code: 'ROOM01',
    phase: 'finished',
    members: [{ account: 'player1' }],
    rematch: { votes: [] },
  });

  assert.strictEqual(client.button().disabled, true);
  assert.strictEqual(client.button().textContent, 'Waiting for another player…');
  assert.match(client.status().textContent, /other player left/i);
});

// ---------------------------------------------------------------------------
// Leaving the room
// ---------------------------------------------------------------------------

test('leaving asks the server before navigating to the lobby', async () => {
  const client = await page();
  client.finish(client.start());

  client.leaveButton().listeners.click();

  assert.strictEqual(client.lastRequest().event, 'room:leave');
  assert.strictEqual(client.lastRequest().ms, 5000);
  assert.strictEqual(client.leaveButton().disabled, true);
  assert.deepStrictEqual(client.assigned, []);

  client.answer({ ok: true });

  assert.deepStrictEqual(client.assigned, ['/lobby.html']);
});

test('a refused leave keeps the player on the results page and shows the error', async () => {
  const client = await page();
  client.finish(client.start());
  client.leaveButton().listeners.click();
  client.answer({ ok: false, error: { message: 'The room could not be left.' } });

  assert.deepStrictEqual(client.assigned, []);
  assert.strictEqual(client.leaveButton().disabled, false);
  assert.strictEqual(client.leaveButton().textContent, 'Leave room and return to lobby');
  assert.strictEqual(client.status().textContent, 'The room could not be left.');
});

test('the lobby is not reopened while the race is still running', async () => {
  const client = await page();
  client.finish(client.start());

  client.roomState({ code: 'ROOM01', phase: 'finished', rematch: { votes: ['player1'] } });

  assert.deepStrictEqual(client.assigned, []);
});

// ---------------------------------------------------------------------------
// A new race
// ---------------------------------------------------------------------------

test('a new bootstrap clears the waiting message of the previous race', async () => {
  const client = await page();
  const first = client.start();
  client.finish(first);
  client.button().listeners.click();
  client.answer({ ok: true, restarted: false });
  assert.ok(client.status().textContent.length > 0);

  client.start();

  assert.strictEqual(client.status().textContent, '');
  assert.strictEqual(client.button().disabled, true);
});

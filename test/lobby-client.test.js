'use strict';

// The lobby page script runs against a stand-in document and socket, so the
// behaviour a player sees can be checked without a browser: which request each
// control sends, what the room panel shows, and where the page navigates.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const ELEMENT_IDS = [
  '#lobby-message',
  '#room-panel',
  '#member-list',
  '#create-room',
  '#join-form',
  '#room-code-display',
  '#room-phase',
  '#room-controls',
  '#ready-button',
  '#room-code',
  '#practice',
  '#manual-test',
  '#leave-room',
  '#sign-out',
  '#welcome',
];

function makeElement(id) {
  return {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    children: [],
    listeners: {},
    addEventListener(event, callback) {
      this.listeners[event] = callback;
    },
    replaceChildren() {
      this.children = [];
    },
    append(child) {
      this.children.push(child);
    },
  };
}

// Loads public/js/lobby.js in a sandbox and exposes the stand-ins it talked to.
async function client({ signedIn = true, username = 'player1', sessionFails = false } = {}) {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, makeElement(id)]));
  const socketHandlers = {};
  const requests = [];
  const fetches = [];
  const location = {
    replaced: [],
    assigned: [],
    reloads: 0,
    replace(url) {
      location.replaced.push(url);
    },
    assign(url) {
      location.assigned.push(url);
    },
    reload() {
      location.reloads += 1;
    },
  };

  let pending = null;
  const socket = {
    on(event, callback) {
      socketHandlers[event] = callback;
    },
    timeout(ms) {
      return {
        emit(event, payload, callback) {
          pending = { event, payload, ms, callback };
          requests.push({ event, payload, ms });
        },
      };
    },
  };

  const document = {
    querySelector(selector) {
      const found = elements.get(selector);
      assert.ok(found, `the page asked for an element the markup does not have: ${selector}`);
      return found;
    },
    createElement() {
      return makeElement('li');
    },
  };

  const context = vm.createContext({
    window: { location },
    document,
    io: () => socket,
    fetch: async (url, options) => {
      fetches.push({ url, options });
      if (sessionFails) {
        throw new Error('offline');
      }
      return {
        ok: true,
        json: async () => ({
          signedIn,
          account: signedIn ? { username } : null,
        }),
      };
    },
    console,
  });

  vm.runInContext(read('public/js/lobby.js'), context);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  return {
    elements,
    socketHandlers,
    requests,
    fetches,
    location,
    // Answers the request the last control sent.
    answer(result) {
      assert.ok(pending, 'no request is waiting for an answer');
      const { callback } = pending;
      pending = null;
      callback(undefined, result);
    },
    timeOut() {
      assert.ok(pending, 'no request is waiting for an answer');
      const { callback } = pending;
      pending = null;
      callback(new Error('timeout'));
    },
    lastRequest() {
      return requests[requests.length - 1];
    },
    async settle() {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    },
  };
}

function roomState(overrides = {}) {
  return {
    code: 'ABC123',
    host: 'player1',
    phase: 'waiting',
    practice: false,
    manualTest: false,
    matchId: null,
    countdownEndsAt: null,
    members: [
      { account: 'player1', host: true, ready: false, connected: true },
      { account: 'player2', host: false, ready: false, connected: true },
    ],
    endedAt: null,
    results: null,
    ...overrides,
  };
}

function memberTexts(browser) {
  return browser.elements.get('#member-list').children.map((item) => item.textContent);
}

// The page builds its payloads inside the sandbox, so their prototypes differ
// from the ones here. Comparing the serialised form keeps the assertion about
// the values instead of about the realm.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Session check on load
// ---------------------------------------------------------------------------

test('a visitor without a session is sent back to the front page', async () => {
  const browser = await client({ signedIn: false });

  assert.deepStrictEqual(browser.location.replaced, ['/']);
});

test('a signed in player sees their account name', async () => {
  const browser = await client({ username: 'player2' });

  assert.strictEqual(browser.elements.get('#welcome').textContent, 'Signed in as player2.');
  assert.deepStrictEqual(browser.location.replaced, []);
});

test('an unreachable server is reported on the page', async () => {
  const browser = await client({ sessionFails: true });

  assert.strictEqual(
    browser.elements.get('#lobby-message').textContent,
    'The server could not be reached.',
  );
});

// ---------------------------------------------------------------------------
// Creating a room
// ---------------------------------------------------------------------------

test('the create button sends the two room options', async () => {
  const browser = await client();
  browser.elements.get('#practice').checked = false;
  browser.elements.get('#manual-test').checked = true;

  browser.elements.get('#create-room').listeners.click();

  assert.deepStrictEqual(plain(browser.lastRequest()), {
    event: 'room:create',
    payload: { practice: false, manualTest: true },
    ms: 5000,
  });
});

test('a created room clears the message', async () => {
  const browser = await client();
  browser.elements.get('#lobby-message').textContent = 'something old';

  browser.elements.get('#create-room').listeners.click();
  browser.answer({ ok: true });
  await browser.settle();

  assert.strictEqual(browser.elements.get('#lobby-message').textContent, '');
});

test('a refused create shows the message the server sent', async () => {
  const browser = await client();

  browser.elements.get('#create-room').listeners.click();
  browser.answer({ ok: false, error: { code: 'not_in_room', message: 'You are not in a room.' } });
  await browser.settle();

  assert.strictEqual(browser.elements.get('#lobby-message').textContent, 'You are not in a room.');
});

test('a refusal without a message falls back to a readable sentence', async () => {
  const browser = await client();

  browser.elements.get('#create-room').listeners.click();
  browser.answer({ ok: false });
  await browser.settle();

  assert.strictEqual(browser.elements.get('#lobby-message').textContent, 'That action failed.');
});

test('a request that times out says so instead of waiting for ever', async () => {
  const browser = await client();

  browser.elements.get('#create-room').listeners.click();
  browser.timeOut();
  await browser.settle();

  assert.strictEqual(browser.elements.get('#lobby-message').textContent, 'Server timed out.');
});

test('a missing answer is reported', async () => {
  const browser = await client();

  browser.elements.get('#create-room').listeners.click();
  browser.answer(undefined);
  await browser.settle();

  assert.strictEqual(browser.elements.get('#lobby-message').textContent, 'No server response.');
});

// ---------------------------------------------------------------------------
// Joining a room
// ---------------------------------------------------------------------------

test('the join form sends the code without spaces and in uppercase', async () => {
  const browser = await client();
  browser.elements.get('#room-code').value = '  abc123  ';
  let prevented = false;

  browser.elements.get('#join-form').listeners.submit({
    preventDefault() {
      prevented = true;
    },
  });

  assert.strictEqual(prevented, true);
  assert.strictEqual(browser.lastRequest().event, 'room:join');
  assert.deepStrictEqual(plain(browser.lastRequest().payload), { code: 'ABC123' });
});

test('a refused join shows the reason', async () => {
  const browser = await client();
  browser.elements.get('#room-code').value = 'ZZZZZZ';

  browser.elements.get('#join-form').listeners.submit({ preventDefault() {} });
  browser.answer({ ok: false, error: { code: 'room_not_found', message: 'No room uses that code.' } });
  await browser.settle();

  assert.strictEqual(browser.elements.get('#lobby-message').textContent, 'No room uses that code.');
});

// ---------------------------------------------------------------------------
// Rendering the room
// ---------------------------------------------------------------------------

test('a room state shows the panel and hides the entry controls', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState());

  assert.strictEqual(browser.elements.get('#room-panel').hidden, false);
  assert.strictEqual(browser.elements.get('#create-room').hidden, true);
  assert.strictEqual(browser.elements.get('#join-form').hidden, true);
  assert.strictEqual(browser.elements.get('#room-code-display').textContent, 'ABC123');
});

test('each member line says whether the seat is host, connected and ready', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState({
    members: [
      { account: 'player1', host: true, ready: true, connected: true },
      { account: 'player2', host: false, ready: false, connected: false },
    ],
  }));

  const lines = memberTexts(browser);
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0], 'player1 · host · connected · ready');
  assert.strictEqual(lines[1], 'player2 · reconnecting · not ready');
});

test('every phase is described in words the player can act on', async () => {
  const browser = await client();
  const phases = {
    waiting: 'Waiting for both players to be ready.',
    countdown: 'Race starts soon…',
    racing: 'Race in progress…',
    finished: 'Race finished. Leave to start a new room.',
  };

  for (const [phase, text] of Object.entries(phases)) {
    browser.socketHandlers['room:state'](roomState({ phase }));
    assert.strictEqual(browser.elements.get('#room-phase').textContent, text, phase);
  }
});

test('an unexpected phase is shown as it came', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState({ phase: 'paused' }));

  assert.strictEqual(browser.elements.get('#room-phase').textContent, 'paused');
});

test('the control help differs for a same device test room', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState({ manualTest: false }));
  const normal = browser.elements.get('#room-controls').textContent;

  browser.socketHandlers['room:state'](roomState({ manualTest: true }));
  const manual = browser.elements.get('#room-controls').textContent;

  assert.ok(normal.startsWith('Owner: WASD / F.'));
  assert.ok(manual.startsWith('Same-device test:'));
});

test('the ready button is disabled until two players are waiting', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState());
  assert.strictEqual(browser.elements.get('#ready-button').disabled, false);

  browser.socketHandlers['room:state'](roomState({
    members: [{ account: 'player1', host: true, ready: false, connected: true }],
  }));
  assert.strictEqual(browser.elements.get('#ready-button').disabled, true);

  browser.socketHandlers['room:state'](roomState({ phase: 'countdown' }));
  assert.strictEqual(browser.elements.get('#ready-button').disabled, true);
});

test('the ready button reads back the state of the signed in player', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState());
  assert.strictEqual(browser.elements.get('#ready-button').textContent, 'Ready');

  browser.socketHandlers['room:state'](roomState({
    members: [
      { account: 'player1', host: true, ready: true, connected: true },
      { account: 'player2', host: false, ready: false, connected: true },
    ],
  }));
  assert.strictEqual(browser.elements.get('#ready-button').textContent, 'Cancel ready');
});

test('a failed render is not triggered by an unknown member name', async () => {
  const browser = await client();
  browser.socketHandlers['room:state'](roomState());

  assert.doesNotThrow(() => {
    browser.socketHandlers['room:state'](roomState({
      members: [{ account: 'someone-else', host: true, ready: true, connected: true }],
    }));
  });
  assert.strictEqual(browser.elements.get('#ready-button').textContent, 'Ready');
});

// ---------------------------------------------------------------------------
// Navigation on a race
// ---------------------------------------------------------------------------

test('the page moves to the race as soon as the room reports racing', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState({ phase: 'racing' }));

  assert.deepStrictEqual(browser.location.assigned, ['/game.html']);
});

test('a waiting room does not navigate', async () => {
  const browser = await client();

  browser.socketHandlers['room:state'](roomState());

  assert.deepStrictEqual(browser.location.assigned, []);
});

test('the page moves to the race on the start message', async () => {
  const browser = await client();

  browser.socketHandlers['race:start']({ matchId: 'm1' });

  assert.deepStrictEqual(browser.location.assigned, ['/game.html']);
});

test('the page moves to the race on a bootstrap, as a reconnecting player would', async () => {
  const browser = await client();

  browser.socketHandlers['race:bootstrap']({ matchId: 'm1' });

  assert.deepStrictEqual(browser.location.assigned, ['/game.html']);
});

test('a refused socket connection sends the player back to the front page', async () => {
  const browser = await client();

  browser.socketHandlers.connect_error(new Error('not signed in'));

  assert.deepStrictEqual(browser.location.replaced, ['/']);
});

// ---------------------------------------------------------------------------
// Ready, leave and sign out
// ---------------------------------------------------------------------------

test('the ready button asks for the opposite of the current state', async () => {
  const browser = await client();
  browser.socketHandlers['room:state'](roomState());

  browser.elements.get('#ready-button').listeners.click();

  assert.strictEqual(browser.lastRequest().event, 'room:ready');
  assert.deepStrictEqual(plain(browser.lastRequest().payload), { ready: true });
});

test('a ready player cancels instead of readying again', async () => {
  const browser = await client();
  browser.socketHandlers['room:state'](roomState({
    members: [
      { account: 'player1', host: true, ready: true, connected: true },
      { account: 'player2', host: false, ready: false, connected: true },
    ],
  }));

  browser.elements.get('#ready-button').listeners.click();

  assert.deepStrictEqual(plain(browser.lastRequest().payload), { ready: false });
});

test('readying before the room state arrived asks to ready', async () => {
  const browser = await client();

  browser.elements.get('#ready-button').listeners.click();

  assert.deepStrictEqual(plain(browser.lastRequest().payload), { ready: true });
});

test('leaving a room reloads the page', async () => {
  const browser = await client();
  browser.socketHandlers['room:state'](roomState());

  browser.elements.get('#leave-room').listeners.click();
  browser.answer({ ok: true });
  await browser.settle();

  assert.strictEqual(browser.lastRequest().event, 'room:leave');
  assert.strictEqual(browser.location.reloads, 1);
});

test('a failed leave keeps the page where it is and shows why', async () => {
  const browser = await client();
  browser.socketHandlers['room:state'](roomState());

  browser.elements.get('#leave-room').listeners.click();
  browser.answer({ ok: false, error: { code: 'not_in_room', message: 'You are not in a room.' } });
  await browser.settle();

  assert.strictEqual(browser.location.reloads, 0);
  assert.strictEqual(browser.elements.get('#lobby-message').textContent, 'You are not in a room.');
});

test('signing out calls the endpoint and returns to the front page', async () => {
  const browser = await client();

  browser.elements.get('#sign-out').listeners.click();
  await browser.settle();

  const logout = browser.fetches.find((entry) => entry.url === '/api/logout');
  assert.ok(logout);
  assert.strictEqual(logout.options.method, 'POST');
  assert.deepStrictEqual(browser.location.assigned, ['/']);
});

// ---------------------------------------------------------------------------
// Errors pushed by the server
// ---------------------------------------------------------------------------

test('an error pushed by the server is shown on the page', async () => {
  const browser = await client();

  browser.socketHandlers['room:error']({ code: 'room_full', message: 'That room already holds two players.' });

  assert.strictEqual(
    browser.elements.get('#lobby-message').textContent,
    'That room already holds two players.',
  );
});

test('the page asks for the session once on load', async () => {
  const browser = await client();

  assert.strictEqual(browser.fetches.filter((entry) => entry.url === '/api/session').length, 1);
});

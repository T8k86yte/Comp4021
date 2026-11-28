'use strict';

// The front page script: switching between the sign in and registration forms,
// posting them, and skipping the page for a player who is already signed in.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function makeForm(id, endpoint, values = {}) {
  return {
    id,
    hidden: false,
    dataset: { endpoint },
    values,
    listeners: {},
    addEventListener(event, callback) {
      this.listeners[event] = callback;
    },
  };
}

function makeButton(showForm) {
  return {
    dataset: { showForm },
    attributes: {},
    listeners: {},
    addEventListener(event, callback) {
      this.listeners[event] = callback;
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
  };
}

// Loads public/js/auth.js in a sandbox and exposes the stand-ins it talked to.
async function client({ signedIn = false, sessionFails = false, respond } = {}) {
  const message = { textContent: '' };
  const signInForm = makeForm('sign-in', '/api/login', { username: 'player1', password: 'player1pass' });
  const registerForm = makeForm('register', '/api/register', {
    username: 'newcomer',
    password: 'abc12345',
    confirmPassword: 'abc12345',
  });
  const forms = [signInForm, registerForm];
  const buttons = [makeButton('sign-in'), makeButton('register')];
  const fetches = [];
  const location = {
    assigned: [],
    replaced: [],
    assign(url) {
      location.assigned.push(url);
    },
    replace(url) {
      location.replaced.push(url);
    },
  };

  const document = {
    querySelector(selector) {
      assert.strictEqual(selector, '#auth-message', `unexpected selector ${selector}`);
      return message;
    },
    querySelectorAll(selector) {
      if (selector === 'form[data-endpoint]') {
        return forms;
      }
      if (selector === '[data-show-form]') {
        return buttons;
      }
      return [];
    },
  };

  class FormData {
    constructor(form) {
      this.form = form;
    }

    entries() {
      // A plain array is iterable, which is all Object.fromEntries needs.
      return Object.entries(this.form.values);
    }
  }

  const context = vm.createContext({
    window: { location },
    document,
    FormData,
    fetch: async (url, options) => {
      fetches.push({ url, options });
      if (sessionFails && url === '/api/session') {
        throw new Error('offline');
      }
      if (url === '/api/session') {
        return {
          ok: true,
          json: async () => ({ signedIn, account: signedIn ? { username: 'player1' } : null }),
        };
      }
      if (typeof respond === 'function') {
        return respond(url, options);
      }
      return { ok: true, json: async () => ({ ok: true, redirect: '/lobby.html' }) };
    },
    console,
  });

  vm.runInContext(read('public/js/auth.js'), context);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  return {
    message,
    forms,
    buttons,
    fetches,
    location,
    async submit(form, { preventDefault } = {}) {
      let prevented = false;
      await form.listeners.submit({
        preventDefault() {
          prevented = true;
          if (preventDefault) {
            preventDefault();
          }
        },
      });
      return prevented;
    },
    async settle() {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    },
  };
}

function jsonOf(entry) {
  return {
    url: entry.url,
    method: entry.options.method,
    contentType: entry.options.headers['Content-Type'],
    body: JSON.parse(entry.options.body),
  };
}

// ---------------------------------------------------------------------------
// Session check on load
// ---------------------------------------------------------------------------

test('a signed in player skips the forms', async () => {
  const browser = await client({ signedIn: true });

  assert.deepStrictEqual(browser.location.replaced, ['/lobby.html']);
});

test('a visitor without a session stays on the page', async () => {
  const browser = await client({ signedIn: false });

  assert.deepStrictEqual(browser.location.replaced, []);
});

test('an unreachable server is reported instead of leaving the page blank', async () => {
  const browser = await client({ sessionFails: true });

  assert.strictEqual(browser.message.textContent, 'The server could not be reached.');
});

test('the session is asked for once on load', async () => {
  const browser = await client();

  assert.strictEqual(browser.fetches.filter((entry) => entry.url === '/api/session').length, 1);
});

// ---------------------------------------------------------------------------
// Switching between the two forms
// ---------------------------------------------------------------------------

test('a switch button shows its own form and hides the other', async () => {
  const browser = await client();
  const [signInButton, registerButton] = browser.buttons;

  registerButton.listeners.click();

  assert.strictEqual(browser.forms[0].hidden, true);
  assert.strictEqual(browser.forms[1].hidden, false);

  signInButton.listeners.click();

  assert.strictEqual(browser.forms[0].hidden, false);
  assert.strictEqual(browser.forms[1].hidden, true);
});

test('the pressed state follows the chosen form', async () => {
  const browser = await client();
  const [signInButton, registerButton] = browser.buttons;

  registerButton.listeners.click();

  assert.strictEqual(registerButton.attributes['aria-pressed'], 'true');
  assert.strictEqual(signInButton.attributes['aria-pressed'], 'false');

  signInButton.listeners.click();

  assert.strictEqual(signInButton.attributes['aria-pressed'], 'true');
  assert.strictEqual(registerButton.attributes['aria-pressed'], 'false');
});

test('switching forms clears the last message', async () => {
  const browser = await client();
  browser.message.textContent = 'Incorrect username or password.';

  browser.buttons[1].listeners.click();

  assert.strictEqual(browser.message.textContent, '');
});

// ---------------------------------------------------------------------------
// Submitting a form
// ---------------------------------------------------------------------------

test('submitting a form stops the browser from posting it itself', async () => {
  const browser = await client();

  const prevented = await browser.submit(browser.forms[0]);

  assert.strictEqual(prevented, true);
});

test('the sign in form posts its fields as JSON to its endpoint', async () => {
  const browser = await client();

  await browser.submit(browser.forms[0]);

  const posted = browser.fetches.find((entry) => entry.url === '/api/login');
  assert.ok(posted);
  assert.deepStrictEqual(jsonOf(posted), {
    url: '/api/login',
    method: 'POST',
    contentType: 'application/json',
    body: { username: 'player1', password: 'player1pass' },
  });
});

test('the registration form posts to the registration endpoint', async () => {
  const browser = await client();

  await browser.submit(browser.forms[1]);

  const posted = browser.fetches.find((entry) => entry.url === '/api/register');
  assert.ok(posted);
  assert.deepStrictEqual(jsonOf(posted).body, {
    username: 'newcomer',
    password: 'abc12345',
    confirmPassword: 'abc12345',
  });
});

test('the page says it is sending while the request is open', async () => {
  const seen = [];
  let browser;
  browser = await client({
    respond: async () => {
      seen.push(browser.message.textContent);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  await browser.submit(browser.forms[0]);

  assert.deepStrictEqual(seen, ['Sending…']);
});

test('a successful sign in follows the redirect the server sent', async () => {
  const browser = await client({
    respond: async () => ({ ok: true, json: async () => ({ ok: true, redirect: '/lobby.html' }) }),
  });

  await browser.submit(browser.forms[0]);

  assert.deepStrictEqual(browser.location.assigned, ['/lobby.html']);
});

test('a success without a redirect falls back to the lobby', async () => {
  const browser = await client({
    respond: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  });

  await browser.submit(browser.forms[1]);

  assert.deepStrictEqual(browser.location.assigned, ['/lobby.html']);
});

test('every error message the server sent is shown', async () => {
  const browser = await client({
    respond: async () => ({
      ok: false,
      json: async () => ({
        ok: false,
        errors: [
          { field: 'username', code: 'missing_username', message: 'Username is required.' },
          { field: 'password', code: 'missing_password', message: 'Password is required.' },
        ],
      }),
    }),
  });

  await browser.submit(browser.forms[0]);

  assert.strictEqual(browser.message.textContent, 'Username is required. Password is required.');
  assert.deepStrictEqual(browser.location.assigned, []);
});

test('a refusal with no message list leaves the message empty rather than stuck', async () => {
  const browser = await client({
    respond: async () => ({ ok: false, json: async () => ({ ok: false }) }),
  });

  await browser.submit(browser.forms[0]);

  assert.strictEqual(browser.message.textContent, '');
});

test('a failed request points the player at the server', async () => {
  const browser = await client({
    respond: async () => {
      throw new Error('offline');
    },
  });

  await browser.submit(browser.forms[0]);

  assert.strictEqual(
    browser.message.textContent,
    'The server could not be reached. Is npm start running?',
  );
  assert.deepStrictEqual(browser.location.assigned, []);
});

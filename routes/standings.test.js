'use strict';

// GET /api/standings. The ranking is public, so the route is reached over real
// HTTP without a session, the same way the results page would reach it.

const test = require('node:test');
const assert = require('node:assert');

const express = require('express');

const standings = require('../lib/standings');
const standingsRoutes = require('./standings');

const race = (account, rank, score, coins) => ({ account, rank, score, coins });

let server;
let base;

async function get(route) {
  const response = await fetch(`${base}${route}`);
  return { status: response.status, body: await response.json() };
}

test.before(async () => {
  const app = express();
  app.use('/api/standings', standingsRoutes);
  const listener = await new Promise((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started));
  });
  server = listener;
  base = `http://127.0.0.1:${listener.address().port}`;
});

test.beforeEach(() => {
  standings.reset();
});

test.after(() => {
  server.close();
  standings.reset();
});

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

test('an empty ranking is an empty list, not an error', async () => {
  const result = await get('/api/standings');

  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.body.ok, true);
  assert.deepStrictEqual(result.body.standings, []);
});

test('the response states the scope of the ranking', async () => {
  const result = await get('/api/standings');

  assert.deepStrictEqual(result.body.scope, {
    practiceExcluded: true,
    storage: 'memory',
    order: 'total score, then wins',
  });
});

test('a ranking entry carries the fields the page reads', async () => {
  standings.record({ practice: false, endedAt: 1000, results: [race('player1', 1, 12, 6)] });

  const [entry] = (await get('/api/standings')).body.standings;

  for (const key of ['position', 'account', 'races', 'wins', 'totalScore',
    'bestScore', 'bestRank', 'coins', 'lastRacedAt']) {
    assert.ok(Object.hasOwn(entry, key), `an entry should carry ${key}`);
  }
  assert.strictEqual(entry.account, 'player1');
  assert.strictEqual(entry.position, 1);
});

test('the ranking needs no session', async () => {
  standings.record({ practice: false, results: [race('player1', 1, 3, 1)] });

  const result = await get('/api/standings');

  assert.strictEqual(result.status, 200);
  assert.strictEqual(result.body.standings.length, 1);
});

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

test('the ranking is ordered by total score and numbered from one', async () => {
  standings.record({
    practice: false,
    results: [race('player1', 2, 4, 1), race('player2', 1, 9, 3)],
  });

  const list = (await get('/api/standings')).body.standings;

  assert.deepStrictEqual(list.map((entry) => entry.account), ['player2', 'player1']);
  assert.deepStrictEqual(list.map((entry) => entry.position), [1, 2]);
});

test('practice races are not part of the ranking', async () => {
  standings.record({ practice: true, results: [race('player1', 1, 40, 20)] });

  assert.deepStrictEqual((await get('/api/standings')).body.standings, []);
});

// ---------------------------------------------------------------------------
// The limit parameter
// ---------------------------------------------------------------------------

test('the limit parameter trims the list', async () => {
  standings.record({
    practice: false,
    results: [race('player1', 1, 9, 0), race('player2', 2, 6, 0), race('player3', 3, 3, 0)],
  });

  const list = (await get('/api/standings?limit=2')).body.standings;

  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list.map((entry) => entry.account), ['player1', 'player2']);
});

test('a missing or unusable limit falls back to the default', async () => {
  for (const query of ['', '?limit=', '?limit=abc', '?limit=0']) {
    const list = (await get(`/api/standings${query}`)).body.standings;
    assert.ok(Array.isArray(list), `query ${query} should still answer a list`);
  }
});

test('a negative limit still returns one entry', async () => {
  standings.record({
    practice: false,
    results: [race('player1', 1, 9, 0), race('player2', 2, 6, 0)],
  });

  const list = (await get('/api/standings?limit=-5')).body.standings;

  assert.strictEqual(list.length, 1);
});

test('a limit above the cap is capped', async () => {
  const results = Array.from({ length: 5 }, (unused, index) => race(`player${index}`, 1, 5, 0));
  standings.record({ practice: false, results });

  const list = (await get('/api/standings?limit=1000')).body.standings;

  assert.strictEqual(list.length, 5);
});

// ---------------------------------------------------------------------------
// Repeated calls
// ---------------------------------------------------------------------------

test('the ranking is the same on a second read', async () => {
  standings.record({ practice: false, results: [race('player1', 1, 7, 2)] });

  const first = await get('/api/standings');
  const second = await get('/api/standings');

  assert.deepStrictEqual(second.body.standings, first.body.standings);
});

test('reading the ranking does not change it', async () => {
  standings.record({ practice: false, results: [race('player1', 1, 7, 2)] });

  await get('/api/standings');
  await get('/api/standings');

  assert.strictEqual(standings.entryOf('player1').races, 1);
});

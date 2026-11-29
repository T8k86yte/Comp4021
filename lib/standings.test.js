'use strict';

const test = require('node:test');
const assert = require('node:assert');

const standings = require('./standings');

const race = (account, rank, score, coins) => ({ account, rank, score, coins });

test.beforeEach(() => standings.reset());

test('a finished race adds to every account it names', () => {
  standings.record({
    practice: false,
    endedAt: 1000,
    results: [race('player1', 1, 12, 6), race('player2', 2, 4, 4)],
  });

  const first = standings.entryOf('player1');
  assert.strictEqual(first.races, 1);
  assert.strictEqual(first.wins, 1);
  assert.strictEqual(first.totalScore, 12);
  assert.strictEqual(first.bestRank, 1);
  assert.strictEqual(standings.entryOf('player2').wins, 0);
});

test('totals accumulate across races and keep the best result', () => {
  standings.record({ practice: false, results: [race('player1', 2, 5, 5)] });
  standings.record({ practice: false, results: [race('player1', 1, 9, 4)] });

  const entry = standings.entryOf('player1');
  assert.strictEqual(entry.races, 2);
  assert.strictEqual(entry.wins, 1);
  assert.strictEqual(entry.totalScore, 14);
  assert.strictEqual(entry.bestScore, 9);
  assert.strictEqual(entry.bestRank, 1);
  assert.strictEqual(entry.coins, 9);
});

test('practice rooms are left out of the totals', () => {
  standings.record({ practice: true, results: [race('player1', 1, 30, 30)] });

  assert.strictEqual(standings.entryOf('player1'), null);
  assert.deepStrictEqual(standings.list(), []);
});

test('the list is ordered by total score, then wins, and is numbered', () => {
  standings.record({
    practice: false,
    results: [race('player1', 2, 8, 2), race('player2', 1, 8, 3), race('player3', 1, 3, 3)],
  });

  const list = standings.list();
  assert.deepStrictEqual(list.map((entry) => entry.account), ['player2', 'player1', 'player3']);
  assert.deepStrictEqual(list.map((entry) => entry.position), [1, 2, 3]);
});

test('a missing or malformed result is ignored instead of throwing', () => {
  standings.record({ practice: false, results: [null, { rank: 1 }, race('player1', 1, 2, 2)] });

  assert.strictEqual(standings.list().length, 1);
  standings.record({ practice: false });
  assert.strictEqual(standings.list().length, 1);
});

// ---------------------------------------------------------------------------
// What a race adds
// ---------------------------------------------------------------------------

test('recording a race reports the entries it changed', () => {
  const changed = standings.record({
    practice: false,
    results: [race('player1', 1, 2, 1), race('player2', 2, 1, 0)],
  });

  assert.deepStrictEqual(changed.map((entry) => entry.account), ['player1', 'player2']);
});

test('a race that is not marked as practice counts', () => {
  standings.record({ results: [race('player1', 1, 4, 2)] });

  assert.strictEqual(standings.entryOf('player1').races, 1);
});

test('a race without a results list changes nothing', () => {
  assert.deepStrictEqual(standings.record({ practice: false, results: null }), []);
  assert.deepStrictEqual(standings.record({ practice: false, results: {} }), []);
  assert.deepStrictEqual(standings.list(), []);
});

test('only rank one counts as a win', () => {
  standings.record({
    practice: false,
    results: [race('player1', 1, 1, 0), race('player2', 2, 1, 0), race('player3', 3, 1, 0)],
  });
  standings.record({ practice: false, results: [{ account: 'player2', score: 1 }] });

  assert.strictEqual(standings.entryOf('player2').wins, 0);
  assert.strictEqual(standings.entryOf('player3').wins, 0);
});

test('a missing score or coin count counts as zero', () => {
  standings.record({ practice: false, results: [{ account: 'player1', rank: 1 }] });

  const entry = standings.entryOf('player1');
  assert.strictEqual(entry.totalScore, 0);
  assert.strictEqual(entry.bestScore, 0);
  assert.strictEqual(entry.coins, 0);
});

test('the best rank is the smallest one seen', () => {
  standings.record({ practice: false, results: [race('player1', 2, 0, 0)] });
  assert.strictEqual(standings.entryOf('player1').bestRank, 2);

  standings.record({ practice: false, results: [race('player1', 1, 0, 0)] });
  assert.strictEqual(standings.entryOf('player1').bestRank, 1);

  standings.record({ practice: false, results: [race('player1', 2, 0, 0)] });
  assert.strictEqual(standings.entryOf('player1').bestRank, 1);
});

test('the last race time comes from the race and is null when unknown', () => {
  standings.record({ practice: false, endedAt: 5000, results: [race('player1', 1, 1, 0)] });
  assert.strictEqual(standings.entryOf('player1').lastRacedAt, 5000);

  standings.record({ practice: false, results: [race('player2', 1, 1, 0)] });
  assert.strictEqual(standings.entryOf('player2').lastRacedAt, null);
});

test('an account listed twice in one race is counted twice', () => {
  // The engine never does this, but a malformed result must not corrupt the
  // totals or throw.
  standings.record({
    practice: false,
    results: [race('player1', 1, 3, 1), race('player1', 2, 1, 0)],
  });

  const entry = standings.entryOf('player1');
  assert.strictEqual(entry.races, 2);
  assert.strictEqual(entry.totalScore, 4);
  assert.strictEqual(entry.wins, 1);
});

// ---------------------------------------------------------------------------
// Reading the ranking
// ---------------------------------------------------------------------------

test('accounts level on score and wins are ordered by name', () => {
  standings.record({
    practice: false,
    results: [race('zoe', 2, 5, 0), race('adam', 2, 5, 0)],
  });

  assert.deepStrictEqual(standings.list().map((entry) => entry.account), ['adam', 'zoe']);
});

test('an account that never raced is not in the ranking', () => {
  standings.record({ practice: false, results: [race('player1', 1, 1, 0)] });

  assert.strictEqual(standings.entryOf('player2'), null);
  assert.strictEqual(standings.list().some((entry) => entry.account === 'player2'), false);
});

test('the entry handed out is a copy', () => {
  standings.record({ practice: false, results: [race('player1', 1, 5, 1)] });

  const entry = standings.entryOf('player1');
  entry.totalScore = 999;
  const listed = standings.list()[0];
  listed.races = 99;

  assert.strictEqual(standings.entryOf('player1').totalScore, 5);
  assert.strictEqual(standings.entryOf('player1').races, 1);
});

test('the list is limited to twenty entries by default', () => {
  const results = Array.from({ length: 25 }, (unused, index) => race(`player${String(index).padStart(2, '0')}`, 1, 25 - index, 0));
  standings.record({ practice: false, results });

  assert.strictEqual(standings.list().length, 20);
});

test('the list never returns more than its cap', () => {
  assert.strictEqual(standings.MAX_ENTRIES, 100);

  const results = Array.from({ length: 105 }, (unused, index) => race(`player${String(index).padStart(3, '0')}`, 1, 105 - index, 0));
  standings.record({ practice: false, results });

  assert.strictEqual(standings.list(1000).length, 100);
});

test('a limit of zero means the default, and a negative one means a single entry', () => {
  standings.record({
    practice: false,
    results: [race('player1', 1, 5, 0), race('player2', 2, 3, 0)],
  });

  // Zero is falsy, so it falls back to the default of twenty.
  assert.strictEqual(standings.list(0).length, 2);
  assert.strictEqual(standings.list(-3).length, 1);
});

test('the position is assigned from the order, not stored', () => {
  standings.record({
    practice: false,
    results: [race('player1', 1, 1, 0), race('player2', 1, 9, 0)],
  });
  assert.strictEqual(standings.list()[0].account, 'player2');

  standings.record({ practice: false, results: [race('player1', 1, 20, 0)] });

  const list = standings.list();
  assert.strictEqual(list[0].account, 'player1');
  assert.strictEqual(list[0].position, 1);
  assert.strictEqual(list[1].position, 2);
});

test('resetting clears every total', () => {
  standings.record({ practice: false, results: [race('player1', 1, 5, 1)] });
  assert.ok(standings.entryOf('player1'));

  standings.reset();

  assert.strictEqual(standings.entryOf('player1'), null);
  assert.deepStrictEqual(standings.list(), []);
});

test('a new race after a reset starts from zero', () => {
  standings.record({ practice: false, results: [race('player1', 1, 5, 1)] });
  standings.reset();
  standings.record({ practice: false, results: [race('player1', 2, 2, 0)] });

  const entry = standings.entryOf('player1');
  assert.strictEqual(entry.races, 1);
  assert.strictEqual(entry.wins, 0);
  assert.strictEqual(entry.totalScore, 2);
});

'use strict';

// Small acceptance checks for project requirements that were visible in the
// shipped pages but were not asserted by the account, race, or HTTP smoke tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const home = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const game = fs.readFileSync(path.join(ROOT, 'public', 'game.html'), 'utf8');
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

test('the home page explains the race and its controls beside sign-in and registration', () => {
  assert.match(home, /Race through the Slums and Downtown/i);
  assert.match(home, /Owner: WASD and F to fire/i);
  assert.match(home, /Guest: arrow keys and Enter to fire/i);
  assert.match(home, /id="login-form"/);
  assert.match(home, /id="register-form"/);
});

test('the gameplay page provides a Canvas, two runner panels, and keyboard guidance', () => {
  assert.match(game, /<canvas\b[^>]*id="race-canvas"/i);
  assert.match(game, /id="you-score"/);
  assert.match(game, /id="rival-score"/);
  assert.match(game, /Owner uses WASD, guest uses arrow keys/);
  assert.match(game, /F or Enter fires/);
});

test('the game-over panel shows player statistics and two clear primary actions', () => {
  const resultsPanel = game.match(/<section id="results-panel"[\s\S]*?<\/section>/)?.[0];
  assert.ok(resultsPanel, 'the game page should include its results panel');
  for (const heading of ['Rank', 'Runner', 'Time', 'Coins', 'Score', 'Stuns', 'Cheat']) {
    assert.match(resultsPanel, new RegExp(`<th>${heading}<\\/th>`));
  }
  assert.match(resultsPanel, /<button id="rematch-button" class="primary-link"/);
  assert.match(resultsPanel, /<button id="leave-room-button" class="primary-link"[^>]*>Leave room and return to lobby/);
  assert.doesNotMatch(resultsPanel, /href=/, 'leaving the results page must use an acknowledged room action');
});

test('the documented single-command server launch defaults to port 8000', () => {
  assert.equal(packageJson.scripts.start, 'node server.js');
  assert.match(server, /Number\(process\.env\.PORT\)\s*\|\|\s*8000/);
  assert.match(server, /httpServer\.listen\(PORT/);
});

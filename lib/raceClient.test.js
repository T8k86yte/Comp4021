'use strict';

// The preview server serves the race engine to the browser by pasting its source
// into one script. The result has to be valid JavaScript that exposes the same
// entry point the playtest page calls.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { raceClientSource } = require('./raceClient');

const RACE_DIR = path.join(__dirname, '..', 'race');

function evaluate() {
  const source = raceClientSource();
  const sandbox = {
    window: {},
    console,
    JSON,
    Math,
    Date,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Map,
    Set,
    structuredClone,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'race-client.js' });
  return sandbox.window.previewRace;
}

test('the source is a non empty string', () => {
  const source = raceClientSource();

  assert.strictEqual(typeof source, 'string');
  assert.ok(source.length > 1000);
});

test('the source defines the entry point the playtest page reads', () => {
  const source = raceClientSource();

  assert.ok(source.includes('window.previewRace'));
  assert.ok(source.includes('const module = { exports: {} };'));
});

test('the source carries the engine rather than loading it at run time', () => {
  const source = raceClientSource();
  const engine = fs.readFileSync(path.join(RACE_DIR, 'index.js'), 'utf8');

  assert.ok(source.includes(engine.trim().slice(0, 200)));
  assert.strictEqual(source.includes('fetch('), false);
});

test('the source evaluates and exposes the engine entry points', () => {
  const preview = evaluate();

  assert.strictEqual(typeof preview.createRace, 'function');
  assert.strictEqual(typeof preview.TICK_MS, 'number');
});

test('the evaluated entry point builds a race on the packaged course', () => {
  const preview = evaluate();
  const race = preview.createRace({
    players: [{ id: 'player1' }, { id: 'player2' }],
    track: preview.track,
    practice: false,
  });
  const snapshot = race.getSnapshot();

  assert.ok(Array.isArray(snapshot.players));
  assert.strictEqual(snapshot.players.length, 2);
  assert.strictEqual(snapshot.status, 'running');
});

test('the packaged course is the full course, not the prototype track', () => {
  const preview = evaluate();
  const full = JSON.parse(fs.readFileSync(path.join(RACE_DIR, 'full-course.json'), 'utf8'));

  assert.strictEqual(preview.track.id, full.id);
  assert.strictEqual(preview.track.name, full.name);
  // The objects come from two realms, so their prototypes differ; compare the
  // serialised form instead.
  assert.strictEqual(JSON.stringify(preview.track.stages), JSON.stringify(full.stages));
  assert.deepStrictEqual(Object.keys(preview.track.segments), Object.keys(full.segments));
});

test('the shared motion helper travels with the engine', () => {
  const source = raceClientSource();
  const motion = fs.readFileSync(path.join(RACE_DIR, '..', 'public', 'js', 'race-motion.js'), 'utf8');

  assert.ok(source.includes(motion.trim().slice(0, 200)));
  assert.ok(source.includes("id === '../public/js/race-motion'"));
});

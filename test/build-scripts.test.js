'use strict';

// The two generator scripts under scripts/ produce the course file and the sound
// effects that are committed to the repository. Running them must reproduce what
// is already there, otherwise the committed artefact and its source have drifted
// apart.
//
// The scripts write to fixed paths, so the writes are captured instead of being
// allowed to touch the working tree.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// Runs a script with its writes captured and returns them keyed by absolute path.
function captureWrites(script) {
  const writes = new Map();
  const working = fs.writeFileSync;
  fs.writeFileSync = (file, data) => {
    writes.set(path.resolve(String(file)), data);
  };
  try {
    const resolved = require.resolve(path.join(ROOT, 'scripts', script));
    delete require.cache[resolved];
    // eslint-disable-next-line global-require, import/no-dynamic-require
    require(resolved);
  } finally {
    fs.writeFileSync = working;
  }
  return writes;
}

function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
}

// ---------------------------------------------------------------------------
// The course file
// ---------------------------------------------------------------------------

// A checkout on Windows may carry CRLF line endings, so the comparison is made
// on the normalised form and the generator's own line ending is checked apart.
function withoutCarriageReturns(text) {
  return text.replace(/\r\n/g, '\n');
}

test('the committed course file is exactly what its generator produces', () => {
  const writes = captureWrites('build-course.js');
  const target = path.join(ROOT, 'race', 'full-course.json');

  assert.ok(writes.has(target), 'the generator should write race/full-course.json');
  const generated = String(writes.get(target));
  const committed = fs.readFileSync(target, 'utf8');

  assert.strictEqual(generated.includes('\r\n'), false, 'the generator writes LF endings');
  assert.strictEqual(withoutCarriageReturns(generated), withoutCarriageReturns(committed));
});

test('the generated course parses and keeps its published identity', () => {
  const writes = captureWrites('build-course.js');
  const course = JSON.parse(String(writes.get(path.join(ROOT, 'race', 'full-course.json'))));

  assert.strictEqual(course.id, 'city-to-crystal-palace');
  assert.strictEqual(course.name, 'City to the Crystal Palace');
  assert.strictEqual(course.startSegmentId, 'slums-basin');
  assert.strictEqual(course.cruiseSpeed, 10);
  assert.strictEqual(course.pacing.roundLimitSeconds, 180);
  assert.deepStrictEqual(Object.keys(course.stages), ['slums', 'downtown', 'spaceport']);
});

test('every segment of the generated course can be reached from the start', () => {
  const writes = captureWrites('build-course.js');
  const course = JSON.parse(String(writes.get(path.join(ROOT, 'race', 'full-course.json'))));

  const reached = new Set([course.startSegmentId]);
  let current = course.segments[course.startSegmentId];
  while (current && current.exits) {
    const next = current.exits[0][0];
    if (reached.has(next)) {
      break;
    }
    reached.add(next);
    current = course.segments[next];
  }

  assert.deepStrictEqual([...reached].sort(), Object.keys(course.segments).sort());
});

test('the generator places the twenty shared coins the design calls for', () => {
  const writes = captureWrites('build-course.js');
  const course = JSON.parse(String(writes.get(path.join(ROOT, 'race', 'full-course.json'))));
  const coins = Object.values(course.segments)
    .flatMap((segment) => segment.objects)
    .filter((object) => object.type === 'coin');

  assert.strictEqual(coins.length, 20);
  assert.strictEqual(new Set(coins.map((coin) => coin.id)).size, 20);
});

// ---------------------------------------------------------------------------
// The sound effects
// ---------------------------------------------------------------------------

test('the committed sounds are exactly what their generator produces', () => {
  const writes = captureWrites('build-sounds.js');
  const committed = fs.readdirSync(path.join(ROOT, 'public', 'sounds'))
    .filter((name) => name.endsWith('.wav'))
    .sort();

  const generated = [...writes.keys()]
    .filter((file) => file.endsWith('.wav'))
    .map((file) => path.basename(file))
    .sort();

  assert.deepStrictEqual(generated, committed);
  for (const name of generated) {
    const onDisk = fs.readFileSync(path.join(ROOT, 'public', 'sounds', name));
    const written = asBuffer(writes.get(path.join(ROOT, 'public', 'sounds', name)));
    assert.ok(written.equals(onDisk), `${name} differs from the generator output`);
  }
});

test('every generated sound is a readable wave file', () => {
  const writes = captureWrites('build-sounds.js');

  for (const [file, data] of writes.entries()) {
    if (!file.endsWith('.wav')) {
      continue;
    }
    const buffer = asBuffer(data);
    assert.strictEqual(buffer.subarray(0, 4).toString('ascii'), 'RIFF', `${file} should start with RIFF`);
    assert.strictEqual(buffer.subarray(8, 12).toString('ascii'), 'WAVE', `${file} should be a wave file`);
    assert.ok(buffer.length > 44, `${file} should carry samples after its header`);
  }
});

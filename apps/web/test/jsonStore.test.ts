import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonStore } from '../src/jsonStore';

/**
 * Regression test for the data wipe that src/jsonStore.ts guards against (its comment, lines 5-11):
 * every save rewrites the WHOLE file from memory, so a store that silently loaded a damaged file
 * as {} would let the next save wipe every saved record. A damaged file must instead lock the
 * store (saves throw), leave the file as it was, and keep a copy beside it.
 *
 * Each test works in its own temp dir and never touches the app's .data/ folder.
 * Run from apps/web: node --import tsx --test test/jsonStore.test.ts
 */

interface Rec {
  label: string;
}

const isRec = (r: unknown): boolean => !!r && typeof r === 'object' && typeof (r as Rec).label === 'string';

let dir = '';
let file = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'whaser-jsonstore-'));
  file = join(dir, 'store.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const open = (): JsonStore<Rec> => new JsonStore<Rec>(file, 'test records', isRec, 'test');
const backups = (): string[] => readdirSync(dir).filter((n) => n.startsWith('store.json.corrupt-'));

/** The heart of the regression: a store that cannot trust its file must refuse to overwrite it. */
function assertLockedAndUntouched(raw: string): void {
  writeFileSync(file, raw);
  const store = open();
  assert.ok(store.locked, 'a damaged file must lock the store, not load as {}');
  assert.deepEqual(store.data, {});
  assert.throws(() => store.save(), 'saving the empty in-memory data must be refused');
  assert.throws(() => store.save({ other: { label: 'new' } }), 'any save must be refused while locked');
  assert.equal(readFileSync(file, 'utf8'), raw, 'the file on disk must be left as it was');
  const copies = backups();
  assert.equal(copies.length, 1, 'a copy of the damaged file must be kept beside it');
  assert.equal(readFileSync(join(dir, copies[0]), 'utf8'), raw);
}

test('invalid JSON locks the store and the next save does not wipe the file', () => {
  assertLockedAndUntouched('{"acme": {"label": "kept"'); // truncated mid-write
});

test('a JSON array (wrong shape) locks the store instead of loading as empty', () => {
  assertLockedAndUntouched('[{"label": "kept"}]');
});

test('a file with no valid records locks the store instead of loading as empty', () => {
  assertLockedAndUntouched('{"acme": {"name": "no label field"}}');
});

test('odd records are dropped, good ones kept, and the original file is preserved', () => {
  const raw = '{"acme": {"label": "kept"}, "globex": {"name": "odd"}}';
  writeFileSync(file, raw);
  const store = open();
  assert.equal(store.locked, null);
  assert.deepEqual(store.data, { acme: { label: 'kept' } });
  assert.equal(readFileSync(file, 'utf8'), raw);
  const copies = backups();
  assert.equal(copies.length, 1);
  assert.equal(readFileSync(join(dir, copies[0]), 'utf8'), raw);
});

test('a missing or blank file is a first run: not locked, empty, and saves work', () => {
  const fresh = open();
  assert.equal(fresh.locked, null);
  assert.deepEqual(fresh.data, {});

  writeFileSync(file, '  \n');
  const blank = open();
  assert.equal(blank.locked, null);
  blank.save({ acme: { label: 'saved' } });
  assert.deepEqual(blank.data, { acme: { label: 'saved' } });
  assert.equal(existsSync(`${file}.tmp`), false, 'the atomic save must not leave its tmp file');

  const reopened = open();
  assert.equal(reopened.locked, null);
  assert.deepEqual(reopened.data, { acme: { label: 'saved' } });
  assert.equal(backups().length, 0);
});

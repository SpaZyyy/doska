import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getOrCreateBrowserUserId,
  getSavedUserName,
  saveBrowserUserName,
  type StorageLike,
} from './userIdentity';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

test('persists generated browser user ID across calls', () => {
  const storage = createMemoryStorage();
  const firstId = getOrCreateBrowserUserId(storage);
  const secondId = getOrCreateBrowserUserId(storage);

  assert.ok(firstId.length >= 4);
  assert.equal(firstId, secondId);
});

test('saves, reads, and updates browser-persisted user name', () => {
  const storage = createMemoryStorage();
  assert.equal(getSavedUserName(storage), null);

  const saved = saveBrowserUserName('  Мария  ', storage);
  assert.equal(saved, 'Мария');
  assert.equal(getSavedUserName(storage), 'Мария');

  const updated = saveBrowserUserName('Елена Петрова', storage);
  assert.equal(updated, 'Елена Петрова');
  assert.equal(getSavedUserName(storage), 'Елена Петрова');

  // Empty name is ignored and does not overwrite existing saved name
  assert.equal(saveBrowserUserName('   ', storage), null);
  assert.equal(getSavedUserName(storage), 'Елена Петрова');
});

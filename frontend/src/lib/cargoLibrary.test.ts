import { createCargo } from './cargo';
import { deleteCargoLibraryEntry, loadCargoLibrary, saveCargoLibrary } from './cargoLibrary';

beforeEach(() => localStorage.clear());

test('saves and reloads private cargo specifications without sharing later edits', () => {
  const original = createCargo('A');
  original.quantity = 48;
  const saved = saveCargoLibrary('客户甲', [original]);
  original.quantity = 1;
  expect(loadCargoLibrary()).toMatchObject([{ id: saved.id, name: '客户甲', items: [{ sku: 'A', quantity: 48 }] }]);
  deleteCargoLibraryEntry(saved.id);
  expect(loadCargoLibrary()).toEqual([]);
});

test('replaces the same named preset and handles corrupt local storage safely', () => {
  saveCargoLibrary('客户甲', [createCargo('A')]);
  saveCargoLibrary('客户甲', [createCargo('B')]);
  expect(loadCargoLibrary()).toHaveLength(1);
  expect(loadCargoLibrary()[0].items[0].sku).toBe('B');
  localStorage.setItem('container-loading-assistant-cargo-library-v1', '{invalid');
  expect(loadCargoLibrary()).toEqual([]);
});

import type { CargoInput } from '../types';

export interface CargoLibraryEntry {
  id: string;
  name: string;
  items: Array<Omit<CargoInput, 'id'>>;
}

const STORAGE_KEY = 'container-loading-assistant-cargo-library-v1';

function validEntry(value: unknown): value is CargoLibraryEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Partial<CargoLibraryEntry>;
  return typeof entry.id === 'string' && typeof entry.name === 'string' && entry.name.trim().length > 0
    && Array.isArray(entry.items) && entry.items.length > 0 && entry.items.length <= 30
    && entry.items.every(item => item && typeof item.sku === 'string' && typeof item.quantity === 'number'
      && typeof item.length_cm === 'number' && typeof item.width_cm === 'number' && typeof item.height_cm === 'number');
}

export function loadCargoLibrary(): CargoLibraryEntry[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter(validEntry).slice(0, 30) : [];
  } catch {
    return [];
  }
}

export function saveCargoLibrary(name: string, cargos: CargoInput[]): CargoLibraryEntry {
  const label = name.trim();
  if (!label || label.length > 80) throw new Error('规格名称须为 1–80 个字符。');
  if (!cargos.length || cargos.length > 30) throw new Error('规格库单次最多保存 30 种货物。');
  const saved = loadCargoLibrary();
  const entry: CargoLibraryEntry = {
    id: 'cargo-library-' + crypto.randomUUID(),
    name: label,
    items: cargos.map(({ id: _id, ...cargo }) => ({ ...cargo })),
  };
  const next = [entry, ...saved.filter(item => item.name !== label)].slice(0, 30);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return entry;
}

export function deleteCargoLibraryEntry(id: string): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(loadCargoLibrary().filter(item => item.id !== id)));
}

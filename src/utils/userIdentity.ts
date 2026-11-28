import { nanoid } from 'nanoid';
import { sanitizeUserName } from '../../shared/protocol';

export const USER_ID_STORAGE_KEY = 'collab_board_user_id';
export const USER_NAME_STORAGE_KEY = 'collab_board_user_name';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

export function getOrCreateBrowserUserId(storage: StorageLike | null = getDefaultStorage()): string {
  try {
    const existing = storage?.getItem(USER_ID_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9_-]{4,40}$/.test(existing)) {
      return existing;
    }
    const created = nanoid(10);
    storage?.setItem(USER_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return nanoid(10);
  }
}

export function getSavedUserName(storage: StorageLike | null = getDefaultStorage()): string | null {
  try {
    const raw = storage?.getItem(USER_NAME_STORAGE_KEY);
    return sanitizeUserName(raw);
  } catch {
    return null;
  }
}

export function saveBrowserUserName(
  rawName: string,
  storage: StorageLike | null = getDefaultStorage()
): string | null {
  const sanitized = sanitizeUserName(rawName);
  if (!sanitized) return null;
  try {
    storage?.setItem(USER_NAME_STORAGE_KEY, sanitized);
  } catch {
    // Ignore storage write errors
  }
  return sanitized;
}

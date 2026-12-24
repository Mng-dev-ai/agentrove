import { jwtSubject } from '@/utils/jwt';
import { logger } from '@/utils/logger';
import type { Message } from '@/types/chat.types';
import { isTauri } from '@tauri-apps/api/core';

const AUTH_TOKEN_KEY = 'auth_token';
const REFRESH_TOKEN_KEY = 'refresh_token';
const AUTH_STORE_PATH = 'auth.store.json';
const AUTH_REMOVAL_PENDING_KEY = 'auth_removal_pending';
const AUTH_REMOVAL_TIMEOUT_MS = 5_000;
const SAVED_CHATS_KEY = 'agentrove-saved-chats';
// Bump when the shape of a message or of a copy changes
const SAVED_CHATS_VERSION = 1;
const UNSENT_MESSAGES_KEY = 'agentrove-unsent-messages';
const SAVED_CHAT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface AuthStoreBackend {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  save(): Promise<void>;
}

const getStorage = (): Storage | null => {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return window.localStorage;
  } catch (error) {
    logger.error('LocalStorage access failed', 'storage.getStorage', error);
    return null;
  }
};

export interface SavedChat {
  id: string;
  savedAt: number;
  // Newest first, as the server sends them
  items: Message[];
}

export const safeGetItem = (key: string): string | null => {
  const storageInstance = getStorage();
  if (!storageInstance) {
    return null;
  }

  try {
    return storageInstance.getItem(key);
  } catch (error) {
    logger.error('LocalStorage get failed', 'storage.safeGetItem', error);
    return null;
  }
};

export const safeSetItem = (key: string, value: string): void => {
  const storageInstance = getStorage();
  if (!storageInstance) {
    return;
  }

  try {
    storageInstance.setItem(key, value);
  } catch (error) {
    logger.error('LocalStorage set failed', 'storage.safeSetItem', error);
  }
};

export const safeRemoveItem = (key: string): void => {
  const storageInstance = getStorage();
  if (!storageInstance) {
    return;
  }

  try {
    storageInstance.removeItem(key);
  } catch (error) {
    logger.error('LocalStorage remove failed', 'storage.safeRemoveItem', error);
  }
};

// One Tauri store load in flight; cleared on failure so the next call retries.
let desktopStorePromise: Promise<AuthStoreBackend | null> | null = null;

async function getDesktopAuthStore(): Promise<AuthStoreBackend | null> {
  if (!isTauri()) {
    return null;
  }
  if (desktopStorePromise) {
    try {
      return await desktopStorePromise;
    } catch (error) {
      desktopStorePromise = null;
      logger.error('Desktop auth store init failed', 'storage.getDesktopAuthStore', error);
      return null;
    }
  }

  desktopStorePromise = (async () => {
    const { load } = await import('@tauri-apps/plugin-store');
    return await load(AUTH_STORE_PATH, { defaults: {}, autoSave: false });
  })();

  try {
    return await desktopStorePromise;
  } catch (error) {
    desktopStorePromise = null;
    logger.error('Desktop auth store init failed', 'storage.getDesktopAuthStore', error);
    return null;
  }
}

let cachedToken: string | null = null;
let cachedRefreshToken: string | null = null;
let tokenCacheInitialized = false;

// The account whose data this page holds in memory, for the page's lifetime: work it started can
// still finish after a sign-out, so another account needs a new page.
let pageAccountId: string | null = null;
const tokenListeners = new Set<() => void>();

function cacheToken(token: string | null): void {
  cachedToken = token;
  pageAccountId ??= token && jwtSubject(token);
  tokenListeners.forEach((listener) => listener());
}

let hydration: Promise<void> | null = null;

let lastDesktopWrite: Promise<boolean> = Promise.resolve(true);

async function writeDesktopAuthState(): Promise<boolean> {
  const store = await getDesktopAuthStore();
  if (!store) {
    return false;
  }

  try {
    if (cachedToken) {
      await store.set(AUTH_TOKEN_KEY, cachedToken);
    } else {
      await store.delete(AUTH_TOKEN_KEY);
    }

    if (cachedRefreshToken) {
      await store.set(REFRESH_TOKEN_KEY, cachedRefreshToken);
    } else {
      await store.delete(REFRESH_TOKEN_KEY);
    }

    await store.save();
    return true;
  } catch (error) {
    logger.error('Desktop auth store persist failed', 'storage.writeDesktopAuthState', error);
    return false;
  }
}

// One write at a time, so a sign-out during a token rotation is the last to reach the disk.
async function persistDesktopAuthState(): Promise<void> {
  const write = lastDesktopWrite.then(writeDesktopAuthState);
  lastDesktopWrite = write;
  if ((await write) && write === lastDesktopWrite) {
    safeRemoveItem(AUTH_REMOVAL_PENDING_KEY);
  }
}

function initTokenCacheFromLocalStorage(): void {
  if (tokenCacheInitialized) return;
  tokenCacheInitialized = true;
  cachedRefreshToken = safeGetItem(REFRESH_TOKEN_KEY);
  cacheToken(safeGetItem(AUTH_TOKEN_KEY));
}

async function hydrateTokenCache(): Promise<void> {
  if (tokenCacheInitialized) {
    return;
  }

  if (!isTauri()) {
    initTokenCacheFromLocalStorage();
    return;
  }

  if (safeGetItem(AUTH_REMOVAL_PENDING_KEY)) {
    await authStorage.clearAuth();
    return;
  }

  const store = await getDesktopAuthStore();
  if (store) {
    try {
      const persistedToken = await store.get<string>(AUTH_TOKEN_KEY);
      const persistedRefreshToken = await store.get<string>(REFRESH_TOKEN_KEY);

      cachedRefreshToken = persistedRefreshToken ?? null;
      cacheToken(persistedToken ?? null);
    } catch (error) {
      logger.error('Desktop auth store read failed', 'storage.authStorage.hydrate', error);
    }
  }

  tokenCacheInitialized = true;
}

// Tauri secure store on desktop, localStorage in browser. In-memory cache for
// sync getToken() on the API hot path; writes go to the backing store async.
export const authStorage = {
  // Shared by the app and the query-cache restore, so both see one store read.
  hydrate: (): Promise<void> => (hydration ??= hydrateTokenCache()),
  getToken: (): string | null => {
    if (!tokenCacheInitialized && !isTauri()) {
      initTokenCacheFromLocalStorage();
    }
    return cachedToken;
  },
  getRefreshToken: (): string | null => {
    if (!tokenCacheInitialized && !isTauri()) {
      initTokenCacheFromLocalStorage();
    }
    return cachedRefreshToken;
  },
  getPageAccountId: (): string | null => pageAccountId,
  // True once the token belongs to another account than the data this page holds.
  hasAccountChanged: (): boolean => {
    const tokenAccountId = cachedToken && jwtSubject(cachedToken);
    return !!pageAccountId && !!tokenAccountId && tokenAccountId !== pageAccountId;
  },
  subscribe: (listener: () => void): (() => void) => {
    tokenListeners.add(listener);
    return () => tokenListeners.delete(listener);
  },
  whenPersisted: async (): Promise<void> => {
    let write: Promise<boolean>;
    do {
      write = lastDesktopWrite;
      await write;
    } while (write !== lastDesktopWrite);
  },
  reload: (): void => {
    if (isTauri() || !getStorage()) {
      return;
    }
    tokenCacheInitialized = false;
    initTokenCacheFromLocalStorage();
  },
  setTokens: async (token: string, refreshToken: string): Promise<void> => {
    cachedRefreshToken = refreshToken;
    tokenCacheInitialized = true;
    cacheToken(token);

    if (isTauri()) {
      // Await so refresh rotation can't finish before the new token hits disk.
      await persistDesktopAuthState();
      safeRemoveItem(AUTH_TOKEN_KEY);
      safeRemoveItem(REFRESH_TOKEN_KEY);
      return;
    }

    safeSetItem(AUTH_TOKEN_KEY, token);
    safeSetItem(REFRESH_TOKEN_KEY, refreshToken);
  },
  clearAuth: async (): Promise<void> => {
    cachedToken = null;
    cachedRefreshToken = null;
    tokenCacheInitialized = true;
    savedChatsStorage.clear();
    unsentMessagesStorage.clear();
    safeRemoveItem(AUTH_TOKEN_KEY);
    safeRemoveItem(REFRESH_TOKEN_KEY);

    if (!isTauri()) {
      return;
    }

    // Outlives a failed or interrupted store write; hydrate then retries the removal.
    safeSetItem(AUTH_REMOVAL_PENDING_KEY, 'true');
    await Promise.race([
      persistDesktopAuthState(),
      new Promise((resolve) => setTimeout(resolve, AUTH_REMOVAL_TIMEOUT_MS)),
    ]);
  },
};

// Cross-tab: another tab rotating tokens must update this tab's memory cache
// or the next refresh replays a rotated-away token.
if (typeof window !== 'undefined' && !isTauri()) {
  window.addEventListener('storage', (event) => {
    if (event.key === AUTH_TOKEN_KEY) {
      cacheToken(event.newValue);
    } else if (event.key === REFRESH_TOKEN_KEY) {
      cachedRefreshToken = event.newValue;
    }
  });
}

let savedChats: SavedChat[] | null = null;
let savedChatsRevision = 0;

const isSavedChat = ({ id, savedAt, items }: SavedChat): boolean =>
  typeof id === 'string' &&
  typeof savedAt === 'number' &&
  items.every((item) => item.chat_id === id);

function loadSavedChats(): SavedChat[] {
  const stored = safeGetItem(SAVED_CHATS_KEY);
  if (!stored) return [];
  try {
    const { v, accountId, chats } = JSON.parse(stored);
    if (
      v === SAVED_CHATS_VERSION &&
      pageAccountId &&
      accountId === pageAccountId &&
      chats.every(isSavedChat)
    ) {
      return chats;
    }
  } catch (error) {
    logger.error('Saved chats are unreadable', 'storage.loadSavedChats', error);
  }
  safeRemoveItem(SAVED_CHATS_KEY);
  return [];
}

// Copies of recently read chats, most recent first. Needs the hydrated account: another account's
// copies are removed by the first read.
export const savedChatsStorage = {
  read: (): SavedChat[] => {
    savedChats ??= loadSavedChats();
    const oldest = Date.now() - SAVED_CHAT_MAX_AGE_MS;
    if (savedChats.some(({ savedAt }) => savedAt < oldest)) {
      savedChatsStorage.write(savedChats.filter(({ savedAt }) => savedAt >= oldest));
    }
    return savedChats;
  },
  write: (chats: SavedChat[]): void => {
    savedChats = chats;
    // A failed write must not leave the previous copies stored
    safeRemoveItem(SAVED_CHATS_KEY);
    safeSetItem(
      SAVED_CHATS_KEY,
      JSON.stringify({ v: SAVED_CHATS_VERSION, accountId: pageAccountId, chats }),
    );
  },
  clear: (): void => {
    savedChats = [];
    savedChatsRevision += 1;
    safeRemoveItem(SAVED_CHATS_KEY);
  },
  drop: (isDropped: (chatId: string) => boolean): void => {
    savedChatsRevision += 1;
    const chats = savedChatsStorage.read();
    const kept = chats.filter(({ id }) => !isDropped(id));
    if (kept.length < chats.length) savedChatsStorage.write(kept);
  },
  // Grows with every removal, so a request sent before one doesn't save its answer.
  getRevision: (): number => savedChatsRevision,
};

let unsentTexts: Record<string, string> = {};

function storeUnsentTexts(texts: Record<string, string>): void {
  unsentTexts = texts;
  // A failed write must not leave a message stored that has been sent since
  safeRemoveItem(UNSENT_MESSAGES_KEY);
  if (Object.keys(texts).length === 0) return;
  safeSetItem(UNSENT_MESSAGES_KEY, JSON.stringify({ accountId: pageAccountId, texts }));
}

// The texts of messages waiting to be sent, by chat id, for a launch after the app was killed.
export const unsentMessagesStorage = {
  write: (chatId: string, text: string): void =>
    storeUnsentTexts({ ...unsentTexts, [chatId]: text }),
  remove: (chatId: string): void => {
    if (!(chatId in unsentTexts)) return;
    const kept = { ...unsentTexts };
    delete kept[chatId];
    storeUnsentTexts(kept);
  },
  // Needs the hydrated account: another account's texts are removed unread.
  take: (): [chatId: string, text: string][] => {
    const stored = safeGetItem(UNSENT_MESSAGES_KEY);
    if (!stored) return [];
    safeRemoveItem(UNSENT_MESSAGES_KEY);
    try {
      const { accountId, texts } = JSON.parse(stored);
      if (pageAccountId && accountId === pageAccountId) return Object.entries(texts);
    } catch (error) {
      logger.error('Unsent messages are unreadable', 'storage.unsentMessagesStorage.take', error);
    }
    return [];
  },
  clear: (): void => storeUnsentTexts({}),
};

const chatEventIds = new Map<string, string>();

export const chatStorage = {
  getEventId: (chatId: string): string | null => chatEventIds.get(chatId) ?? null,
  setEventId: (chatId: string, eventId: string): void => {
    chatEventIds.set(chatId, eventId);
  },
  removeEventId: (chatId: string): void => {
    chatEventIds.delete(chatId);
  },
};

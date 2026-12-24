import { authStorage } from '@/utils/storage';
import { invalidateSessionAndRedirect } from '@/utils/authSession';
import { channelMachineId, chatMachineId, sandboxMachineId } from '@/store/machineOrigin';
import { jwtExpiryMs, jwtSubject } from '@/utils/jwt';
import { HEADER_TIMEOUT, NetworkError, isTransientStatus } from '@/types/errors.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import {
  getMachineAccessToken,
  isSessionLost,
  markMachineSessionRevoked,
  onlineMachineUrl,
  refreshMachineAccess,
} from '@/services/machineSession';

export type ApiResponseError = Error & { status: number; code?: string; details?: unknown };

type RequestMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

interface RequestOptions extends RequestInit {
  data?: unknown;
  formData?: FormData;
  signal?: AbortSignal;
  // Set for GETs and for POSTs that are safe to repeat; other requests wait without a limit
  headerTimeoutMs?: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
}

const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 30_000;

// Sent without a token, so they work whichever account is stored.
const SIGN_IN_ENDPOINTS = ['/auth/register', '/auth/jwt/login'];

const LOCAL_REFRESH_LOCK = 'agentrove-local-session-refresh';
// Must exceed the backend SQLite busy_timeout (30s): aborting doesn't stop the server consuming the token.
const REFRESH_TIMEOUT_MS = 45_000;
const TRANSIENT_RETRY_DELAY_MS = 1000;
const LAUNCH_RENEWAL_WAIT_MS = 5000;
export const HEADER_TIMEOUT_MS = 20_000;

class RefreshTokenError extends Error {
  status: number;

  constructor(status: number, message = 'Token refresh failed') {
    super(message);
    this.name = 'RefreshTokenError';
    this.status = status;
  }
}

export type { ApiStreamResponse as StreamResponse } from '@/types/stream.types';

function transientRetryBackoff(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, TRANSIENT_RETRY_DELAY_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const serverTimeoutError = () =>
  new NetworkError('The server took too long to answer', HEADER_TIMEOUT);

// Chained by hand: supported iOS versions can lack AbortSignal.any.
async function fetchWithHeaderTimeout(
  url: string,
  config: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const { signal } = config;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...config, signal: controller.signal });
  } catch (error) {
    if (timedOut) throw serverTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Limits the silence between chunks, not the whole read: a slow body that keeps arriving is fine.
async function readText(response: Response, idleTimeoutMs?: number): Promise<string> {
  if (idleTimeoutMs === undefined || !response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let timedOut = false;
  const expire = () => {
    timedOut = true;
    void reader.cancel();
  };
  while (true) {
    const timer = setTimeout(expire, idleTimeoutMs);
    const { done, value } = await reader.read().finally(() => clearTimeout(timer));
    if (timedOut) throw serverTimeoutError();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

const trimTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

const resolveHttpBaseUrl = (rawUrl: string): string =>
  trimTrailingSlash(new URL(rawUrl, window.location.origin).toString());

const resolveWsBaseUrl = (rawUrl: string): string => {
  const normalized = new URL(rawUrl, window.location.origin);
  normalized.protocol = ['https:', 'wss:'].includes(normalized.protocol) ? 'wss:' : 'ws:';
  return trimTrailingSlash(normalized.toString());
};

interface ClientAuth {
  getToken: () => string | null;
  getPageAccountId: () => string | null;
  reload: () => void;
  canRefresh: () => boolean;
  refresh: (baseUrl: string) => Promise<string>;
  onSessionExpired: () => void;
}

// Desktop reinstall can leave a stale refresh token after backend identity reset; 401 is terminal.
function shouldInvalidateSession(error: unknown): boolean {
  return error instanceof RefreshTokenError && error.status === 401;
}

// Missing/undecodable claims or exp within buffer → don't open long-lived connections on it.
function accessTokenExpiresSoon(token: string): boolean {
  const expiresAt = jwtExpiryMs(token);
  return expiresAt === null || expiresAt - Date.now() < ACCESS_TOKEN_EXPIRY_BUFFER_MS;
}

function isOtherAccount(ownerId: string | null, token: string | null): boolean {
  const accountId = token && jwtSubject(token);
  return !!ownerId && !!accountId && ownerId !== accountId;
}

const stringField = (value: unknown, key: string): string | undefined => {
  const field: unknown =
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  return typeof field === 'string' ? field : undefined;
};

const readableDetail = (detail: unknown): string | undefined => {
  if (typeof detail === 'string') return detail;
  // FastAPI 422s carry a list of validation errors in `detail`
  if (Array.isArray(detail)) {
    return detail
      .flatMap((item: unknown) => {
        const message = typeof item === 'string' ? item : stringField(item, 'msg');
        return message === undefined ? [] : [message];
      })
      .join('; ');
  }
  return (
    stringField(detail, 'message') ?? stringField(detail, 'msg') ?? stringField(detail, 'detail')
  );
};

const responseError = async (
  response: Response,
  idleTimeoutMs?: number,
): Promise<ApiResponseError> => {
  const status = response.status;
  try {
    const text = await readText(response, idleTimeoutMs);
    if (!text) {
      return Object.assign(new Error(`HTTP error! status: ${status}`), { status });
    }
    const body: { message?: unknown; detail?: unknown; details?: unknown } | null =
      JSON.parse(text);
    const message =
      stringField(body, 'message') || readableDetail(body?.detail) || response.statusText;
    return Object.assign(new Error(message), {
      status,
      code: stringField(body, 'error_code'),
      details: body?.details,
    });
  } catch (error) {
    if (error instanceof NetworkError) throw error;
    return Object.assign(new Error(response.statusText || 'An error occurred'), { status });
  }
};

async function refreshLocalSession(baseUrl: string): Promise<string> {
  const observedRefreshToken = authStorage.getRefreshToken();
  return navigator.locks.request(LOCAL_REFRESH_LOCK, () =>
    rotateLocalSession(baseUrl, observedRefreshToken),
  );
}

async function rotateLocalSession(
  baseUrl: string,
  observedRefreshToken: string | null,
): Promise<string> {
  authStorage.reload();
  if (authStorage.hasAccountChanged()) {
    throw new RefreshTokenError(0);
  }
  const refreshToken = authStorage.getRefreshToken();
  // Another tab signing in stores its access token first, so a fresh one can lack a refresh token.
  if (refreshToken !== observedRefreshToken) {
    const currentToken = authStorage.getToken();
    if (currentToken && !accessTokenExpiresSoon(currentToken)) {
      return currentToken;
    }
  }
  if (!refreshToken) {
    throw new RefreshTokenError(401, 'No refresh token available');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
  let response: Response;
  let data: TokenResponse | null;
  try {
    response = await fetch(`${baseUrl}/auth/jwt/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: controller.signal,
    }).catch(() => {
      throw new RefreshTokenError(0);
    });

    data = response.ok
      ? await response.json().catch(() => {
          throw new RefreshTokenError(0);
        })
      : null;
  } finally {
    clearTimeout(timeout);
  }

  authStorage.reload();
  if (authStorage.hasAccountChanged()) {
    throw new RefreshTokenError(0);
  }
  const currentRefreshToken = authStorage.getRefreshToken();
  if (currentRefreshToken !== refreshToken) {
    const currentToken = authStorage.getToken();
    if (currentToken && !accessTokenExpiresSoon(currentToken)) {
      return currentToken;
    }
    throw new RefreshTokenError(currentRefreshToken ? 0 : 401);
  }

  if (!data) {
    throw new RefreshTokenError(response.status);
  }
  // Await: desktop persist is disk; quit mid-write can leave the rotated-away token.
  await authStorage.setTokens(data.access_token, data.refresh_token);
  return data.access_token;
}

class APIClient {
  private resolveBaseUrl: () => string;
  private auth: ClientAuth;
  private redirect: RequestRedirect;
  private refreshingPromise: Promise<string> | null = null;
  private launchRenewal: Promise<string | null | undefined> | null = null;

  constructor(resolveBaseUrl: () => string, auth: ClientAuth, redirect: RequestRedirect) {
    this.resolveBaseUrl = resolveBaseUrl;
    this.auth = auth;
    this.redirect = redirect;
  }

  getBaseUrl(): string {
    return this.resolveBaseUrl();
  }

  // Prefer this over guessing which store pairs with the client (e.g. SSE query param).
  getToken(): string | null {
    return this.auth.getToken();
  }

  // For SSE openers that bypass request(): may need a refresh after restart / dead feed.
  async getValidToken(): Promise<string | null> {
    const cached = this.pageAccountToken();
    if (!this.auth.canRefresh()) return cached;
    // Don't rotate on every open — churns refresh tokens and can strand clients mid-rotation.
    if (cached && !accessTokenExpiresSoon(cached)) return cached;
    try {
      await this.refreshTokenIfNeeded(cached);
      return this.pageAccountToken();
    } catch (error) {
      // Terminal refresh failure: tear down so SSE reopen loops don't retry forever.
      if (shouldInvalidateSession(error)) {
        this.assertStillStored(cached);
        this.auth.onSessionExpired();
        return null;
      }
      throw error;
    }
  }

  // GETs wait for this, or an expired token costs each of them a 401 first. After a failure or
  // the time limit they are sent with the stored token.
  renewTokenAtLaunch(): void {
    const timeLimit = new Promise<undefined>((resolve) =>
      setTimeout(resolve, LAUNCH_RENEWAL_WAIT_MS),
    );
    this.launchRenewal = Promise.race([
      this.getValidToken().catch(() => undefined),
      timeLimit,
    ]).finally(() => {
      this.launchRenewal = null;
    });
  }

  private authHeaders(token: string | null, includeContentType = true): Record<string, string> {
    return {
      ...(includeContentType ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async refreshTokenIfNeeded(staleToken: string | null): Promise<string> {
    if (this.refreshingPromise) {
      return this.refreshingPromise;
    }
    // A late 401 for an already-replaced, still-valid token only needs the retry; refreshing would rotate again.
    const current = this.auth.getToken();
    if (current && current !== staleToken && !accessTokenExpiresSoon(current)) {
      return current;
    }
    if (!this.auth.canRefresh()) {
      throw new RefreshTokenError(401, 'No refresh token available');
    }

    this.refreshingPromise = this.auth.refresh(this.resolveBaseUrl());

    try {
      return await this.refreshingPromise;
    } finally {
      this.refreshingPromise = null;
    }
  }

  // The page still holds the previous account's data until it is replaced.
  private pageAccountToken(): string | null {
    const token = this.auth.getToken();
    if (isOtherAccount(this.auth.getPageAccountId(), token)) {
      throw new RefreshTokenError(0, 'Another account is signed in');
    }
    return token;
  }

  // A 401 condemns only the token it answered; a sign-in may have replaced it since.
  private assertStillStored(rejectedToken: string | null): void {
    this.auth.reload();
    const token = this.auth.getToken();
    if (token && token !== rejectedToken) throw new RefreshTokenError(0);
  }

  private async recoverFromUnauthorized(
    sentToken: string | null,
    ownerId: string | null,
  ): Promise<boolean> {
    this.auth.reload();
    const sentWithoutSession = !sentToken && !ownerId && this.auth.getPageAccountId() !== null;
    if (sentWithoutSession) throw new RefreshTokenError(0);
    try {
      await this.refreshTokenIfNeeded(sentToken);
      if (isOtherAccount(sentToken && jwtSubject(sentToken), this.auth.getToken())) {
        throw new RefreshTokenError(0);
      }
      return true;
    } catch (error) {
      if (!shouldInvalidateSession(error)) throw error;
      this.assertStillStored(sentToken);
      this.auth.onSessionExpired();
      return false;
    }
  }

  private async rejection(
    response: Response,
    sentToken: string | null,
    idleTimeoutMs?: number,
  ): Promise<ApiResponseError> {
    const error = await responseError(response, idleTimeoutMs);
    if (response.status === 401) this.assertStillStored(sentToken);
    return error;
  }

  private async handleResponse<T>(
    response: Response,
    sentToken: string | null,
    idleTimeoutMs?: number,
  ): Promise<T | null> {
    if (!response.ok) {
      throw await this.rejection(response, sentToken, idleTimeoutMs);
    }

    const text = await readText(response, idleTimeoutMs);
    return text ? JSON.parse(text) : null;
  }

  private async request<T>(
    endpoint: string,
    method: RequestMethod = 'GET',
    options: RequestOptions = {},
    additionalHeaders: Record<string, string> = {},
    isRetry = false,
    isTransientRetry = false,
  ): Promise<T | null> {
    const { data, formData, signal, headerTimeoutMs, ...customConfig } = options;

    const ownerId = this.auth.getPageAccountId();
    let token = SIGN_IN_ENDPOINTS.includes(endpoint) ? null : this.pageAccountToken();
    if (this.launchRenewal && method === 'GET' && token) {
      if ((await this.launchRenewal) === null) throw new Error('Session expired');
      token = this.pageAccountToken();
    }
    const config: RequestInit = {
      method,
      headers: {
        ...this.authHeaders(token, !formData),
        ...additionalHeaders,
      },
      signal,
      ...customConfig,
      redirect: this.redirect,
    };

    if (data) {
      config.body = JSON.stringify(data);
    }

    if (formData) {
      config.body = formData;
    }

    const url = `${this.resolveBaseUrl()}${endpoint}`;
    let response: Response;
    try {
      response = await (headerTimeoutMs === undefined
        ? fetch(url, config)
        : fetchWithHeaderTimeout(url, config, headerTimeoutMs));
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      throw new NetworkError();
    }

    if (response.status === 401 && !isRetry && !endpoint.includes('/auth/jwt/')) {
      if (await this.recoverFromUnauthorized(token, ownerId)) {
        return this.request<T>(
          endpoint,
          method,
          options,
          additionalHeaders,
          true,
          isTransientRetry,
        );
      }
      throw new Error('Session expired');
    }

    // Only GET: replaying a mutation whose first attempt reached the server duplicates it.
    if (method === 'GET' && !isTransientRetry && isTransientStatus(response.status)) {
      void response.body?.cancel();
      await transientRetryBackoff(signal);
      return this.request<T>(endpoint, method, options, additionalHeaders, isRetry, true);
    }

    return this.handleResponse(response, token, method === 'GET' ? HEADER_TIMEOUT_MS : undefined);
  }

  async get<T>(endpoint: string, signal?: AbortSignal, headerTimeoutMs = HEADER_TIMEOUT_MS) {
    return this.request<T>(endpoint, 'GET', { signal, headerTimeoutMs });
  }

  async post<T>(endpoint: string, data?: unknown, signal?: AbortSignal, headerTimeoutMs?: number) {
    return this.request<T>(endpoint, 'POST', { data, signal, headerTimeoutMs });
  }

  async patch<T>(endpoint: string, data?: unknown, signal?: AbortSignal) {
    return this.request<T>(endpoint, 'PATCH', { data, signal });
  }

  async put<T>(endpoint: string, data?: unknown, signal?: AbortSignal) {
    return this.request<T>(endpoint, 'PUT', { data, signal });
  }

  async putBlob<T>(endpoint: string, blob: Blob, signal?: AbortSignal) {
    return this.request<T>(
      endpoint,
      'PUT',
      { body: blob, signal },
      { 'Content-Type': 'application/octet-stream' },
    );
  }

  async postForm<T>(endpoint: string, formData: FormData, signal?: AbortSignal) {
    return this.request<T>(endpoint, 'POST', { formData, signal });
  }

  async delete<T = unknown>(endpoint: string, signal?: AbortSignal) {
    return this.request<T>(endpoint, 'DELETE', { signal });
  }

  async getBlob(
    endpoint: string,
    signal?: AbortSignal,
    headerTimeoutMs: number | null = HEADER_TIMEOUT_MS,
    isRetry = false,
  ): Promise<Blob> {
    const ownerId = this.auth.getPageAccountId();
    const token = this.pageAccountToken();
    const url = `${this.resolveBaseUrl()}${endpoint}`;
    const config: RequestInit = {
      method: 'GET',
      headers: this.authHeaders(token, false),
      redirect: this.redirect,
      signal,
    };
    const response = await (headerTimeoutMs === null
      ? fetch(url, config)
      : fetchWithHeaderTimeout(url, config, headerTimeoutMs));

    if (response.status === 401 && !isRetry) {
      if (await this.recoverFromUnauthorized(token, ownerId)) {
        return this.getBlob(endpoint, signal, headerTimeoutMs, true);
      }
      throw new Error('Session expired');
    }

    if (!response.ok) {
      throw await this.rejection(response, token);
    }

    return response.blob();
  }

  async openStream(endpoint: string, signal: AbortSignal, isRetry = false): Promise<Response> {
    const ownerId = this.auth.getPageAccountId();
    const token = this.pageAccountToken();
    const response = await fetch(`${this.resolveBaseUrl()}${endpoint}`, {
      method: 'GET',
      headers: { ...this.authHeaders(token, false), Accept: 'text/event-stream' },
      cache: 'no-store',
      redirect: this.redirect,
      signal,
    });

    if (
      response.status === 401 &&
      !isRetry &&
      (await this.recoverFromUnauthorized(token, ownerId))
    ) {
      return this.openStream(endpoint, signal, true);
    }

    return response;
  }
}

// Desktop has no VITE_* (port via setApiPort); default keeps the initial URL valid.
let API_BASE_URL: string = resolveHttpBaseUrl(
  import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8081/api/v1',
);
export let WS_BASE_URL: string = resolveWsBaseUrl(
  import.meta.env.VITE_WS_URL ?? 'ws://localhost:8081/api/v1/ws',
);

const localAuth: ClientAuth = {
  getToken: () => authStorage.getToken(),
  getPageAccountId: () => authStorage.getPageAccountId(),
  reload: () => authStorage.reload(),
  canRefresh: () => !!authStorage.getRefreshToken(),
  refresh: refreshLocalSession,
  onSessionExpired: invalidateSessionAndRedirect,
};

export const apiClient = new APIClient(() => API_BASE_URL, localAuth, 'follow');

function machineAuth(machineId: string): ClientAuth {
  return {
    getToken: () => getMachineAccessToken(machineId),
    getPageAccountId: () => null,
    reload: () => {},
    canRefresh: () => true,
    refresh: async () => {
      try {
        return await refreshMachineAccess(machineId);
      } catch (error) {
        throw new RefreshTokenError(isSessionLost(error) ? 401 : 0);
      }
    },
    onSessionExpired: () => markMachineSessionRevoked(machineId),
  };
}

const machineClients = new Map<string, APIClient>();

export function getMachineClient(machineId: string): APIClient {
  if (machineId === LOCAL_MACHINE_ID) return apiClient;
  let client = machineClients.get(machineId);
  if (!client) {
    client = new APIClient(
      () => `${onlineMachineUrl(machineId)}/api/v1`,
      machineAuth(machineId),
      'error',
    );
    machineClients.set(machineId, client);
  }
  return client;
}

export function disposeMachineClient(machineId: string): void {
  machineClients.delete(machineId);
}

function getMachineWsBaseUrl(machineId: string): string {
  if (machineId === LOCAL_MACHINE_ID) return WS_BASE_URL;
  return resolveWsBaseUrl(`${onlineMachineUrl(machineId)}/api/v1/ws`);
}

export function resolveChatClient(chatId: string | undefined): APIClient {
  return getMachineClient(chatMachineId(chatId));
}

export function resolveChannelClient(channelId: string): APIClient {
  return getMachineClient(channelMachineId(channelId));
}

export function resolveSandboxClient(sandboxId: string | undefined): APIClient {
  return getMachineClient(sandboxMachineId(sandboxId));
}

export function resolveSandboxWs(sandboxId: string): string {
  return getMachineWsBaseUrl(sandboxMachineId(sandboxId));
}

export function setApiPort(port: number): void {
  const origin = `http://127.0.0.1:${port}`;
  API_BASE_URL = `${origin}/api/v1`;
  WS_BASE_URL = `ws://127.0.0.1:${port}/api/v1/ws`;
}

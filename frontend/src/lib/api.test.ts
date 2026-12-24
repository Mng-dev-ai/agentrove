// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { onSessionExpired } = vi.hoisted(() => ({ onSessionExpired: vi.fn() }));

vi.mock('@/utils/authSession', () => ({ invalidateSessionAndRedirect: onSessionExpired }));

import { authService } from '@/services/authService';
import { sandboxService } from '@/services/sandboxService';
import { apiClient, getMachineClient } from './api';
import { withAuth } from '@/services/base/BaseService';
import { NetworkError } from '@/types/errors.types';
import { MachineUnavailableError, storeMachineAccess } from '@/services/machineSession';
import { machineVault } from '@/services/machineVault';
import { useMachineStore } from '@/store/machineStore';
import { authStorage } from '@/utils/storage';

const json = (body: unknown, status = 200) =>
  new Response(body == null ? '' : JSON.stringify(body), { status });
const tokens = (access: string, refresh: string) =>
  json({ access_token: access, refresh_token: refresh, token_type: 'bearer' });
const bearerOf = (init?: RequestInit) =>
  (init?.headers as Record<string, string> | undefined)?.Authorization;

// Only the base64 payload's exp claim is read.
const jwtWithExp = (expSecs: number) => `h.${btoa(JSON.stringify({ exp: expSecs }))}.s`;

const fetchMock = vi.fn<typeof fetch>();
const isRefresh = (url: unknown) => String(url).endsWith('/auth/jwt/refresh');

// An empty refresh token reads as "none".
const signIn = (access: string, refresh = '') => authStorage.setTokens(access, refresh);

beforeEach(async () => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  localStorage.clear();
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: (_name: string, callback: () => unknown) => callback() },
  });
  await signIn('access');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('APIClient success + error shaping', () => {
  it('parses a JSON body on success', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 7 }));
    await expect(apiClient.get('/thing')).resolves.toEqual({ id: 7 });
  });

  it('returns null for an empty 200 body', async () => {
    fetchMock.mockResolvedValueOnce(json(null, 200));
    await expect(apiClient.get('/thing')).resolves.toBeNull();
  });

  it('throws with the JSON `message` and attaches the status', async () => {
    fetchMock.mockResolvedValueOnce(json({ message: 'boom' }, 500));
    await expect(apiClient.post('/thing')).rejects.toMatchObject({ message: 'boom', status: 500 });
  });

  it('falls back to `detail` then statusText for the error message', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: 'nope' }, 422));
    await expect(apiClient.get('/thing')).rejects.toMatchObject({ message: 'nope' });

    fetchMock.mockResolvedValueOnce(
      new Response('plain text', { status: 500, statusText: 'Boom' }),
    );
    await expect(apiClient.post('/thing')).rejects.toMatchObject({ message: 'Boom' });
  });

  it.each([
    [[{ msg: 'field required', loc: ['body'] }, { msg: 'too long' }], 'field required; too long'],
    [['a', 'b'], 'a; b'],
    [['only'], 'only'],
    [['a', { msg: 'b' }, 7, { loc: ['x'] }], 'a; b'],
    [[7, null], 'Unprocessable'],
    [{ message: 'from message' }, 'from message'],
    [{ msg: 'from msg' }, 'from msg'],
    [{ detail: 'nested' }, 'nested'],
    [{ code: 'E1' }, 'Unprocessable'],
  ])('turns a `detail` of %j into %j', async (detail, message) => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail }), { status: 422, statusText: 'Unprocessable' }),
    );
    await expect(apiClient.get('/thing')).rejects.toMatchObject({ message });
  });

  it('attaches the server error_code and details to JSON and blob errors', async () => {
    const body = {
      detail: 'Chat not found',
      message: 'Chat not found',
      error_code: 'CHAT_NOT_FOUND',
      details: { chat_id: 'c1' },
    };
    const expected = {
      message: 'Chat not found',
      status: 404,
      code: 'CHAT_NOT_FOUND',
      details: { chat_id: 'c1' },
    };
    fetchMock.mockResolvedValueOnce(json(body, 404));
    await expect(apiClient.get('/thing')).rejects.toMatchObject(expected);

    fetchMock.mockResolvedValueOnce(json(body, 404));
    await expect(apiClient.getBlob('/file')).rejects.toMatchObject(expected);
  });

  it('uses a status placeholder when the error body is empty', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(apiClient.post('/thing')).rejects.toMatchObject({
      message: 'HTTP error! status: 503',
    });
  });

  it('converts fetch rejections to NetworkError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Load failed'));
    await expect(apiClient.get('/thing')).rejects.toBeInstanceOf(NetworkError);
  });

  it('surfaces an unavailable machine without fetching', async () => {
    await expect(getMachineClient('gone').get('/thing')).rejects.toBeInstanceOf(
      MachineUnavailableError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rethrows fetch aborts unchanged', async () => {
    const error = new DOMException('The operation was aborted', 'AbortError');
    fetchMock.mockRejectedValueOnce(error);
    await expect(apiClient.get('/thing')).rejects.toBe(error);
  });
});

describe('APIClient 401 handling', () => {
  it('refreshes the token, persists it, and retries once with the new bearer', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock
      .mockResolvedValueOnce(json({ message: 'unauth' }, 401))
      .mockResolvedValueOnce(tokens('a2', 'r2'))
      .mockResolvedValueOnce(json({ ok: true }));

    await expect(apiClient.get('/thing')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bearerOf(fetchMock.mock.calls[2][1])).toBe('Bearer a2');
    expect(authStorage.getToken()).toBe('a2');
    expect(authStorage.getRefreshToken()).toBe('r2');
  });

  it('refreshes and replays a POST once after a 401', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock
      .mockResolvedValueOnce(json({ message: 'unauth' }, 401))
      .mockResolvedValueOnce(tokens('a2', 'r2'))
      .mockResolvedValueOnce(json({ message: 'unauth' }, 401));

    await expect(apiClient.post('/thing', { a: 1 })).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect(bearerOf(fetchMock.mock.calls[2][1])).toBe('Bearer a2');
  });

  it('tears down the session on a 401 with no refresh token', async () => {
    fetchMock.mockResolvedValueOnce(json({ message: 'unauth' }, 401));

    await expect(apiClient.get('/thing')).rejects.toThrow('Session expired');
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('tears down the session on a blob 401 with no refresh token', async () => {
    fetchMock.mockResolvedValueOnce(json({ message: 'unauth' }, 401));

    await expect(apiClient.getBlob('/file')).rejects.toThrow('Session expired');
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('tears down the session when the refresh itself returns 401', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock
      .mockResolvedValueOnce(json({ message: 'unauth' }, 401))
      .mockResolvedValueOnce(json({ message: 'dead' }, 401));

    await expect(apiClient.get('/thing')).rejects.toThrow('Session expired');
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('shares one refresh across concurrent 401s and retries each with the new token', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock.mockImplementation(async (url, init) => {
      if (isRefresh(url)) return tokens('new-access', 'new-refresh');
      return bearerOf(init) === 'Bearer new-access'
        ? json({ path: new URL(String(url)).pathname })
        : json({ detail: 'expired' }, 401);
    });

    const results = await Promise.all([apiClient.get('/a'), apiClient.get('/b')]);

    expect(results).toEqual([{ path: '/api/v1/a' }, { path: '/api/v1/b' }]);
    expect(fetchMock.mock.calls.filter(([url]) => isRefresh(url))).toHaveLength(1);
    expect(authStorage.getRefreshToken()).toBe('new-refresh');
  });

  it('keeps the session when the refresh fails transiently', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock.mockImplementation(async (url) =>
      isRefresh(url) ? json({ detail: 'down' }, 503) : json({ detail: 'expired' }, 401),
    );

    await expect(apiClient.get('/a')).rejects.toThrow('Token refresh failed');

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(authStorage.getToken()).toBe('access');
    expect(authStorage.getRefreshToken()).toBe('refresh-tok');
  });

  it('retries a late 401 on the pre-refresh token without refreshing again', async () => {
    const fresh = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    await signIn('old-access', 'refresh-tok');
    let refreshes = 0;
    let releaseStream: ((response: Response) => void) | undefined;
    fetchMock.mockImplementation((url, init) => {
      if (isRefresh(url)) {
        refreshes += 1;
        return Promise.resolve(tokens(refreshes === 1 ? fresh : 'second', `r${refreshes + 1}`));
      }
      if (String(url).endsWith('/events') && bearerOf(init) === 'Bearer old-access') {
        return new Promise<Response>((resolve) => (releaseStream = resolve));
      }
      return Promise.resolve(
        bearerOf(init) === `Bearer ${fresh}` ? json({ ok: true }) : json({}, 401),
      );
    });

    const stream = apiClient.openStream('/events', new AbortController().signal);
    await vi.waitFor(() => expect(releaseStream).toBeDefined());
    await apiClient.get('/a');
    releaseStream!(json({}, 401));

    await expect(stream).resolves.toMatchObject({ status: 200 });
    expect(refreshes).toBe(1);
    expect(bearerOf(fetchMock.mock.lastCall?.[1])).toBe(`Bearer ${fresh}`);
  });

  it('refreshes on a late 401 when the replacement token has also expired', async () => {
    const fresh = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    await signIn('old-access', 'refresh-tok');
    let refreshes = 0;
    let releaseSlow: ((response: Response) => void) | undefined;
    fetchMock.mockImplementation((url, init) => {
      if (isRefresh(url)) {
        refreshes += 1;
        return Promise.resolve(tokens(fresh, 'r3'));
      }
      if (bearerOf(init) === 'Bearer old-access') {
        return new Promise<Response>((resolve) => (releaseSlow = resolve));
      }
      return Promise.resolve(
        bearerOf(init) === `Bearer ${fresh}` ? json({ ok: true }) : json({}, 401),
      );
    });

    const slow = apiClient.get('/slow');
    await vi.waitFor(() => expect(releaseSlow).toBeDefined());
    await authStorage.setTokens(jwtWithExp(Math.floor(Date.now() / 1000) - 10), 'r2');
    releaseSlow!(json({}, 401));

    await expect(slow).resolves.toEqual({ ok: true });
    expect(refreshes).toBe(1);
    expect(bearerOf(fetchMock.mock.lastCall?.[1])).toBe(`Bearer ${fresh}`);
  });
});

describe('APIClient transient-status retry', () => {
  const TRANSIENT_STATUSES = [500, 503, 504];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(TRANSIENT_STATUSES)('never retries a POST receiving %i', async (status) => {
    fetchMock.mockResolvedValue(json({ detail: 'down' }, status));

    await expect(apiClient.post('/thing', { a: 1 })).rejects.toMatchObject({ status });
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(TRANSIENT_STATUSES)('retries a GET receiving %i once and resolves', async (status) => {
    fetchMock
      .mockResolvedValueOnce(json({ detail: 'down' }, status))
      .mockResolvedValueOnce(json({ id: 7 }));

    const result = apiClient.get('/thing');
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual({ id: 7 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(TRANSIENT_STATUSES)(
    'does not retry a GET a second time when the retry also receives %i',
    async (status) => {
      fetchMock.mockImplementation(async () => json({ detail: 'down' }, status));

      const result = expect(apiClient.get('/thing')).rejects.toMatchObject({ status });
      await vi.runAllTimersAsync();

      await result;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects an aborted GET immediately during the backoff', async () => {
    fetchMock.mockResolvedValue(json({ detail: 'down' }, 503));
    const controller = new AbortController();

    const result = apiClient.get('/thing', controller.signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledOnce();
    controller.abort();

    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('spends the 401 replay and the transient retry once each on one GET', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock.mockImplementation(async (url, init) => {
      if (isRefresh(url)) return tokens('new-access', 'new-refresh');
      return bearerOf(init) === 'Bearer access'
        ? json({ detail: 'expired' }, 401)
        : json({ detail: 'down' }, 503);
    });

    const result = expect(apiClient.get('/thing')).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();

    await result;
    expect(fetchMock.mock.calls.filter(([url]) => !isRefresh(url))).toHaveLength(3);
  });
});

describe('withAuth error classification', () => {
  it('keeps the session on a non-401 error whose text mentions Unauthorized', async () => {
    await signIn('access', 'refresh-tok');
    fetchMock.mockResolvedValueOnce(json({ detail: 'Upstream Unauthorized' }, 400));

    await expect(withAuth(() => apiClient.get('/settings/'))).rejects.toMatchObject({
      status: 400,
    });
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(authStorage.getToken()).toBe('access');
    expect(authStorage.getRefreshToken()).toBe('refresh-tok');
  });
});

describe('refresh racing another tab', () => {
  const otherAccess = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);

  const startRefreshThenRotateElsewhere = async () => {
    await signIn('access', 'refresh-tok');
    let resolveRefresh: ((response: Response) => void) | undefined;
    fetchMock.mockImplementation((url, init) => {
      if (isRefresh(url)) return new Promise<Response>((resolve) => (resolveRefresh = resolve));
      return Promise.resolve(
        bearerOf(init) === 'Bearer access' ? json({ detail: 'expired' }, 401) : json({ ok: true }),
      );
    });
    const pending = apiClient.get('/thing');
    await vi.waitFor(() => expect(resolveRefresh).toBeDefined());
    await authStorage.setTokens(otherAccess, 'other-refresh');
    return { pending, resolveRefresh: resolveRefresh! };
  };

  it("keeps the other tab's pair when the late refresh succeeds", async () => {
    const { pending, resolveRefresh } = await startRefreshThenRotateElsewhere();

    resolveRefresh(tokens('late-access', 'late-refresh'));

    await expect(pending).resolves.toEqual({ ok: true });

    expect(authStorage.getToken()).toBe(otherAccess);
    expect(authStorage.getRefreshToken()).toBe('other-refresh');
    expect(bearerOf(fetchMock.mock.lastCall?.[1])).toBe(`Bearer ${otherAccess}`);
  });

  it("keeps the session and uses the other tab's pair when the late refresh 401s", async () => {
    const { pending, resolveRefresh } = await startRefreshThenRotateElsewhere();

    resolveRefresh(json({ detail: 'invalid' }, 401));

    await expect(pending).resolves.toEqual({ ok: true });
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(authStorage.getToken()).toBe(otherAccess);
    expect(authStorage.getRefreshToken()).toBe('other-refresh');
    expect(bearerOf(fetchMock.mock.lastCall?.[1])).toBe(`Bearer ${otherAccess}`);
  });
});

describe('a 401 answered after another sign-in', () => {
  const jwtFor = (sub: string, id = '') =>
    `h.${btoa(JSON.stringify({ sub, id, exp: Math.floor(Date.now() / 1000) + 3600 }))}.s`;
  const accountA = jwtFor('user-A');
  const accountB = jwtFor('user-B');
  const answers: { refresh?: (response: Response) => void; mutation?: () => void } = {};

  const sentMutations = () =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/chat/chats/all'))
      .map(([, init]) => bearerOf(init));

  const storeFromOtherTab = (access: string, refresh: string) => {
    localStorage.setItem('auth_token', access);
    localStorage.setItem('refresh_token', refresh);
  };

  const startRefresh = async () => {
    await signIn(accountA, 'refresh-A');
    fetchMock.mockImplementation((url, init) => {
      if (String(url).endsWith('/auth/jwt/logout')) return Promise.resolve(json(null));
      if (String(url).endsWith('/auth/jwt/login')) {
        return Promise.resolve(tokens(accountB, 'refresh-B'));
      }
      if (isRefresh(url)) return new Promise((resolve) => (answers.refresh = resolve));
      return Promise.resolve(
        bearerOf(init) === `Bearer ${accountA}` ? json({ detail: 'expired' }, 401) : json({}),
      );
    });
    return apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
  };

  const expectAccountBUntouched = () => {
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(localStorage.getItem('auth_token')).toBe(accountB);
    expect(localStorage.getItem('refresh_token')).toBe('refresh-B');
    expect(authStorage.getToken()).toBe(accountB);
  };

  beforeEach(() => {
    answers.refresh = undefined;
    answers.mutation = undefined;
  });

  it.each([
    { seen: 'nothing', events: [] },
    { seen: 'only the sign-out', events: ['auth_token', 'refresh_token'] },
  ])('does not retry as the new account when the tab has seen $seen', async ({ events }) => {
    const started = startRefresh();
    await vi.waitFor(() => expect(answers.refresh).toBeDefined());
    for (const key of events) {
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }));
    }
    storeFromOtherTab(accountB, 'refresh-B');

    answers.refresh!(tokens(jwtFor('user-A', 'late'), 'late-refresh-A'));

    expect(await started).toMatchObject({ status: 0 });
    expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
    expectAccountBUntouched();
  });

  it('does not retry a request sent before a sign-out and sign-in in this tab', async () => {
    await signIn(accountA, 'refresh-A');
    fetchMock.mockImplementation((url) => {
      if (String(url).endsWith('/auth/jwt/logout')) return Promise.resolve(json(null));
      if (String(url).endsWith('/auth/jwt/login')) {
        return Promise.resolve(tokens(accountB, 'refresh-B'));
      }
      if (sentMutations().length > 1) return Promise.resolve(json({}));
      return new Promise((resolve) => {
        answers.mutation = () => resolve(json({ detail: 'expired' }, 401));
      });
    });
    const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
    await authService.logout(() => {});
    await authService.login({ username: 'b@example.com', password: 'password' });

    answers.mutation!();

    expect(await pending).toMatchObject({ status: 0 });
    expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
    expectAccountBUntouched();
  });

  it('does not retry when the refresh outlives a sign-out and sign-in in this tab', async () => {
    const started = startRefresh();
    await vi.waitFor(() => expect(answers.refresh).toBeDefined());
    await authService.logout(() => {});
    await authService.login({ username: 'b@example.com', password: 'password' });

    answers.refresh!(tokens(jwtFor('user-A', 'late'), 'late-refresh-A'));

    expect(await started).toMatchObject({ status: 0 });
    expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
    expectAccountBUntouched();
  });

  it.each([
    { renewedAs: 'remote-user', resends: true },
    { renewedAs: 'other-remote-user', resends: false },
  ])('re-sends a machine request renewed as $renewedAs: $resends', async (row) => {
    await signIn(accountA, 'refresh-A');
    await signIn(accountB, 'refresh-B');
    expect(authStorage.hasAccountChanged()).toBe(true);
    const paired = jwtFor('remote-user');
    const renewed = jwtFor(row.renewedAs, 'renewed');
    const grant = { expires_at: Math.floor(Date.now() / 1000) + 3600 };
    useMachineStore.setState({
      machines: [{ id: 'm1', name: 'Remote', url: 'https://remote.test', pairing: null }],
      connections: { m1: { status: 'online' } },
    });
    storeMachineAccess('m1', { ...grant, access_token: paired });
    vi.spyOn(machineVault, 'refresh').mockResolvedValue({ ...grant, access_token: renewed });
    fetchMock.mockImplementation((_url, init) =>
      Promise.resolve(bearerOf(init) === `Bearer ${paired}` ? json(null, 401) : json({})),
    );

    const result = await getMachineClient('m1')
      .delete('/chat/chats/all')
      .catch((error: unknown) => error);

    expect(result).toEqual(row.resends ? {} : expect.objectContaining({ status: 0 }));
    expect(sentMutations()).toEqual(
      row.resends ? [`Bearer ${paired}`, `Bearer ${renewed}`] : [`Bearer ${paired}`],
    );
  });

  it.each([
    { stored: 'a newer sign-in of the same account', pair: [jwtFor('user-A', 'newer'), 'newer-A'] },
    { stored: 'a sign-in of another account', pair: [accountB, 'refresh-B'] },
    { stored: 'the rejected token', pair: null },
  ])('ends the session on a rejected retry only when $stored is stored', async ({ pair }) => {
    for (const send of [
      () => apiClient.delete('/chat/chats/all'),
      () => apiClient.getBlob('/chat/chats/all'),
    ]) {
      onSessionExpired.mockClear();
      fetchMock.mockClear();
      const renewed = jwtFor('user-A', 'renewed');
      await signIn(accountA, 'refresh-A');
      fetchMock.mockImplementation(async (url) => {
        if (isRefresh(url)) return tokens(renewed, 'renewed-A');
        if (sentMutations().length > 1 && pair) storeFromOtherTab(pair[0], pair[1]);
        return json({ detail: 'revoked' }, 401);
      });

      await expect(withAuth(send)).rejects.toThrow();

      expect(sentMutations()).toEqual([`Bearer ${accountA}`, `Bearer ${renewed}`]);
      expect(onSessionExpired).toHaveBeenCalledTimes(pair ? 0 : 1);
      expect([localStorage.getItem('auth_token'), localStorage.getItem('refresh_token')]).toEqual(
        pair ?? [renewed, 'renewed-A'],
      );
    }
  });

  it('keeps a sign-in stored while the body of a second 401 is still arriving', async () => {
    const renewed = jwtFor('user-A', 'renewed');
    await signIn(accountA, 'refresh-A');
    let secondBody: ReadableStreamDefaultController<Uint8Array> | undefined;
    fetchMock.mockImplementation(async (url) => {
      if (isRefresh(url)) return tokens(renewed, 'renewed-A');
      if (sentMutations().length === 1) return json({ detail: 'expired' }, 401);
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (secondBody = controller),
      });
      return new Response(stream, { status: 401 });
    });
    const pending = withAuth(() => apiClient.delete('/chat/chats/all')).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(secondBody).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve));

    storeFromOtherTab(accountB, 'refresh-B');
    secondBody!.close();

    expect(await pending).toMatchObject({ status: 0 });
    expectAccountBUntouched();
  });

  it('reports the 404 of a GET that was pending while the token was renewed', async () => {
    await signIn(accountA, 'refresh-A');
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = apiClient.get('/thing');
    await signIn(jwtFor('user-A', 'renewed'), 'renewed-A');

    answer(json({ detail: 'missing' }, 404));

    await expect(pending).rejects.toMatchObject({ status: 404, message: 'missing' });
  });

  it.each([
    { name: 'request', send: () => apiClient.patch('/chat/chats/all', { value: 'A' }) },
    { name: 'getBlob', send: () => apiClient.getBlob('/chat/chats/all') },
    {
      name: 'openStream',
      send: () => apiClient.openStream('/chat/chats/all', new AbortController().signal),
    },
    { name: 'getValidToken', send: () => apiClient.getValidToken() },
  ])('refuses $name while another account is stored', async ({ send }) => {
    await signIn(accountA, 'refresh-A');
    await signIn(accountB, 'refresh-B');
    fetchMock.mockImplementation(async () => json({}));

    await expect(send()).rejects.toMatchObject({ status: 0 });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses the token of another account that getValidToken finds after a refresh', async () => {
    await signIn(`h.${btoa(JSON.stringify({ sub: 'user-A', exp: 1 }))}.s`, 'refresh-A');
    fetchMock.mockImplementation(async () => tokens(accountB, 'refresh-B'));

    await expect(apiClient.getValidToken()).rejects.toMatchObject({ status: 0 });
  });

  it('signs in and up without a token while another account is stored', async () => {
    await signIn(accountA, 'refresh-A');
    await signIn(accountB, 'refresh-B');
    const accountC = jwtFor('user-C');
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('/auth/register') ? json({ id: 'c' }) : tokens(accountC, 'refresh-C'),
    );

    await authService.signup({
      email: 'c@example.com',
      username: 'account_c',
      password: 'password',
    });

    expect(fetchMock.mock.calls.map(([, init]) => bearerOf(init))).toEqual([undefined, undefined]);
    expect(localStorage.getItem('auth_token')).toBe(accountC);
  });

  it.each([
    { name: 'request', send: (client: typeof apiClient) => client.delete('/file') },
    { name: 'getBlob', send: (client: typeof apiClient) => client.getBlob('/file') },
    {
      name: 'openStream',
      send: (client: typeof apiClient) => client.openStream('/file', new AbortController().signal),
    },
  ])('does not replay a $name sent before the first sign-in of a page', async ({ send }) => {
    localStorage.clear();
    vi.resetModules();
    const fresh = await import('./api');
    const { authStorage: freshStorage } = await import('@/utils/storage');
    const answer = holdFirst('/file');
    const pending = send(fresh.apiClient).catch((error: unknown) => error);
    await freshStorage.setTokens(accountA, 'refresh-A');

    answer(json({ detail: 'missing' }, 401));

    expect(await pending).toMatchObject({ status: 0 });
    expect(sentTo('/file')).toEqual([undefined]);
  });

  it('ends the session without a refresh request when the lock finds no tokens', async () => {
    await signIn(accountA, 'refresh-A');
    fetchMock.mockResolvedValue(json({ detail: 'expired' }, 401));
    vi.spyOn(navigator.locks, 'request').mockImplementation((async (
      _name: string,
      callback: () => unknown,
    ) => {
      localStorage.clear();
      return callback();
    }) as typeof navigator.locks.request);

    await expect(apiClient.delete('/chat/chats/all')).rejects.toThrow('Session expired');

    expect(fetchMock.mock.calls.filter(([url]) => isRefresh(url))).toEqual([]);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('keeps a session whose refresh token was replaced during a failed refresh', async () => {
    const expired = `h.${btoa(JSON.stringify({ sub: 'user-A', exp: 1 }))}.s`;
    await signIn(expired, 'refresh-A');
    fetchMock.mockImplementation(async (url) => {
      if (isRefresh(url)) localStorage.setItem('refresh_token', 'other-refresh');
      return json({ detail: 'expired' }, 401);
    });

    await expect(apiClient.delete('/chat/chats/all')).rejects.toMatchObject({ status: 0 });

    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(localStorage.getItem('refresh_token')).toBe('other-refresh');
  });

  it("does not spend another account's refresh token once the lock is held", async () => {
    await signIn(accountA, 'refresh-A');
    fetchMock.mockImplementation(async (url) =>
      isRefresh(url) ? tokens(accountB, 'spent') : json({ detail: 'expired' }, 401),
    );
    vi.spyOn(navigator.locks, 'request').mockImplementation((async (
      _name: string,
      callback: () => unknown,
    ) => {
      storeFromOtherTab(`h.${btoa(JSON.stringify({ sub: 'user-B', exp: 1 }))}.s`, 'refresh-B');
      return callback();
    }) as typeof navigator.locks.request);

    await expect(apiClient.delete('/chat/chats/all')).rejects.toMatchObject({ status: 0 });

    expect(fetchMock.mock.calls.filter(([url]) => isRefresh(url))).toEqual([]);
    expect(localStorage.getItem('refresh_token')).toBe('refresh-B');
  });

  it('does not write a refreshed pair over the access token of another sign-in', async () => {
    const started = startRefresh();
    await vi.waitFor(() => expect(answers.refresh).toBeDefined());
    localStorage.setItem('auth_token', accountB);

    answers.refresh!(tokens(jwtFor('user-A', 'late'), 'late-refresh-A'));

    expect(await started).toMatchObject({ status: 0 });
    expect(localStorage.getItem('auth_token')).toBe(accountB);
  });

  const storageEvent = (key: string, newValue: string | null) =>
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));

  const holdFirst = (path: string) => {
    let answer!: (response: Response) => void;
    let held = false;
    fetchMock.mockImplementation((url) => {
      if (String(url).endsWith('/auth/jwt/logout')) return Promise.resolve(json(null));
      if (String(url).endsWith('/auth/jwt/login')) {
        return Promise.resolve(tokens(accountB, 'refresh-B'));
      }
      if (held || !String(url).endsWith(path)) return Promise.resolve(json({}));
      held = true;
      return new Promise((resolve) => (answer = resolve));
    });
    return (response: Response) => answer(response);
  };

  const sentTo = (path: string) =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith(path))
      .map(([, init]) => bearerOf(init));

  it.each([
    { events: 'have arrived', arrived: true },
    { events: 'are still pending', arrived: false },
  ])('does not replay a tokenless request when the sign-in events $events', async ({ arrived }) => {
    await signIn(accountA, 'refresh-A');
    const answer = holdFirst('/chat/chats/all');
    storageEvent('auth_token', null);
    storageEvent('refresh_token', null);
    const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
    storeFromOtherTab(accountB, 'refresh-B');
    if (arrived) {
      storageEvent('auth_token', accountB);
      storageEvent('refresh_token', 'refresh-B');
    }

    answer(json({ detail: 'missing' }, 401));

    expect(await pending).toMatchObject({ status: 0 });
    expect(sentMutations()).toEqual([undefined]);
    expectAccountBUntouched();
  });

  it('ends the session on a tokenless 401 after another tab signed out', async () => {
    await signIn(accountA, 'refresh-A');
    fetchMock.mockResolvedValue(json({ detail: 'missing' }, 401));
    localStorage.clear();
    storageEvent('auth_token', null);
    storageEvent('refresh_token', null);

    await expect(apiClient.delete('/chat/chats/all')).rejects.toThrow('Session expired');

    expect(sentMutations()).toEqual([undefined]);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('ends the session when another tab signs out during a refresh', async () => {
    const started = startRefresh();
    await vi.waitFor(() => expect(answers.refresh).toBeDefined());
    localStorage.clear();

    answers.refresh!(tokens(jwtFor('user-A', 'late'), 'late-refresh-A'));

    expect(await started).toMatchObject({ message: 'Session expired' });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('auth_token')).toBeNull();
  });

  it('ends the session at once when a revoked token has no refresh token', async () => {
    await signIn(accountA);
    fetchMock.mockResolvedValue(json({ detail: 'revoked' }, 401));
    const lock = vi.spyOn(navigator.locks, 'request');

    await expect(apiClient.delete('/chat/chats/all')).rejects.toThrow('Session expired');

    expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(lock).not.toHaveBeenCalled();
  });

  describe('when another tab has stored only the first of its new tokens', () => {
    // A fast device clock reads the new token as expired; a fresh one would hide a missing guard.
    const halfOfAccountB = `h.${btoa(JSON.stringify({ sub: 'user-B', exp: 1 }))}.s`;

    const storeHalfOfAccountB = () => {
      localStorage.setItem('auth_token', halfOfAccountB);
      localStorage.removeItem('refresh_token');
    };

    const expectHalfOfAccountBKept = () => {
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(localStorage.getItem('auth_token')).toBe(halfOfAccountB);
    };

    const holdRefreshLock = () => {
      let grantLock!: () => void;
      const lock = new Promise<void>((resolve) => (grantLock = resolve));
      const request = vi
        .spyOn(navigator.locks, 'request')
        .mockImplementation(((_name: string, callback: () => unknown) =>
          lock.then(callback)) as typeof navigator.locks.request);
      return { request, grantLock };
    };

    it.each([
      { after: 'no sign-out', signOut: async () => {} },
      { after: 'a sign-out in this tab', signOut: () => authService.logout(() => {}) },
    ])('keeps them when a refresh is answered after $after', async ({ signOut }) => {
      const started = startRefresh();
      await vi.waitFor(() => expect(answers.refresh).toBeDefined());
      await signOut();
      storeHalfOfAccountB();

      answers.refresh!(tokens(jwtFor('user-A', 'late'), 'late-refresh-A'));

      expect(await started).toMatchObject({ status: 0 });
      expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
      expectHalfOfAccountBKept();
    });

    it.each([
      { name: 'getBlob', send: () => apiClient.getBlob('/file') },
      {
        name: 'openStream',
        send: () => apiClient.openStream('/file', new AbortController().signal),
      },
    ])('keeps them and does not retry $name', async ({ send }) => {
      await signIn(accountA, 'refresh-A');
      const answer = holdFirst('/file');
      const pending = send().catch((error: unknown) => error);
      storeHalfOfAccountB();

      answer(json({ detail: 'expired' }, 401));

      expect(await pending).toMatchObject({ status: 0 });
      expect(sentTo('/file')).toEqual([`Bearer ${accountA}`]);
      expectHalfOfAccountBKept();
    });

    it('keeps them when a refresh gets the lock after a sign-out in this tab', async () => {
      const { request, grantLock } = holdRefreshLock();
      const started = startRefresh();
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      await authService.logout(() => {});
      storeHalfOfAccountB();

      grantLock();

      expect(await started).toMatchObject({ status: 0 });
      expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
      expectHalfOfAccountBKept();
    });

    it('keeps them when an old 401 arrives between a removal of both tokens', async () => {
      await signIn(accountA, 'refresh-A');
      const answer = holdFirst('/chat/chats/all');
      const { grantLock } = holdRefreshLock();
      const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
      await authService.logout(() => {});
      localStorage.removeItem('auth_token');
      localStorage.setItem('refresh_token', 'refresh-B');

      answer(json({ detail: 'expired' }, 401));
      await new Promise((resolve) => setTimeout(resolve));
      storeHalfOfAccountB();
      grantLock();

      expect(await pending).toMatchObject({ status: 0 });
      expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
      expectHalfOfAccountBKept();
    });

    it.each([
      { moment: 'the 401 arrives' },
      { moment: 'the refresh is answered' },
      { moment: 'the refresh gets the lock' },
    ])('retries with a new sign-in as the same account when $moment', async ({ moment }) => {
      const signedInAgain = jwtFor('user-A', 'signed-in-again');
      const storeHalf = () => {
        localStorage.setItem('auth_token', signedInAgain);
        localStorage.removeItem('refresh_token');
      };
      let pending: Promise<unknown>;
      if (moment === 'the 401 arrives') {
        await signIn(accountA, 'refresh-A');
        const answer = holdFirst('/chat/chats/all');
        const { grantLock } = holdRefreshLock();
        pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
        storeHalf();
        answer(json({ detail: 'expired' }, 401));
        await new Promise((resolve) => setTimeout(resolve));
        localStorage.setItem('refresh_token', 'refresh-again');
        grantLock();
      } else if (moment === 'the refresh is answered') {
        pending = startRefresh();
        await vi.waitFor(() => expect(answers.refresh).toBeDefined());
        storeHalf();
        answers.refresh!(tokens(jwtFor('user-A', 'late'), 'late-refresh-A'));
      } else {
        const { request, grantLock } = holdRefreshLock();
        pending = startRefresh();
        await vi.waitFor(() => expect(request).toHaveBeenCalled());
        storeHalf();
        grantLock();
      }

      expect(await pending).toEqual({});
      expect(sentMutations()).toEqual([`Bearer ${accountA}`, `Bearer ${signedInAgain}`]);
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(localStorage.getItem('auth_token')).toBe(signedInAgain);
      expect(localStorage.getItem('refresh_token')).not.toBe('late-refresh-A');
    });

    it.each([
      { name: 'request', send: () => apiClient.delete('/chat/chats/all') },
      { name: 'getValidToken', send: () => apiClient.getValidToken() },
    ])('keeps those of the same account read as expired by $name', async ({ send }) => {
      const expiredFor = (id: string) =>
        `h.${btoa(JSON.stringify({ sub: 'user-A', id, exp: 1 }))}.s`;
      const signedInAgain = expiredFor('signed-in-again');
      await signIn(expiredFor('old'), 'refresh-A');
      fetchMock.mockImplementation(async (url) => {
        if (isRefresh(url)) {
          localStorage.setItem('auth_token', signedInAgain);
          localStorage.removeItem('refresh_token');
        }
        return json({ detail: 'expired' }, 401);
      });

      await expect(send()).rejects.toMatchObject({ status: 0 });

      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(localStorage.getItem('auth_token')).toBe(signedInAgain);
    });

    it('keeps those of the same account when the rejected request had no token', async () => {
      const halfOfAccountA = `h.${btoa(JSON.stringify({ sub: 'user-A', exp: 1 }))}.s`;
      await signIn(accountA, 'refresh-A');
      const answer = holdFirst('/chat/chats/all');
      await authService.logout(() => {});
      const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
      localStorage.setItem('auth_token', halfOfAccountA);

      answer(json({ detail: 'missing' }, 401));

      expect(await pending).toMatchObject({ status: 0 });
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(localStorage.getItem('auth_token')).toBe(halfOfAccountA);
    });

    it('keeps them when getValidToken gets the refresh lock', async () => {
      const expired = `h.${btoa(JSON.stringify({ sub: 'user-A', exp: 1 }))}.s`;
      await signIn(expired, 'refresh-A');
      const { grantLock } = holdRefreshLock();
      const pending = apiClient.getValidToken().catch((error: unknown) => error);
      storeHalfOfAccountB();

      grantLock();

      expect(await pending).toMatchObject({ status: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
      expectHalfOfAccountBKept();
    });
  });

  it('keeps the new tokens when only the first of their storage events has arrived', async () => {
    await signIn(accountA, 'refresh-A');
    const answer = holdFirst('/chat/chats/all');
    const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
    storageEvent('auth_token', null);
    storageEvent('refresh_token', null);
    localStorage.removeItem('refresh_token');
    localStorage.setItem('auth_token', accountB);
    storageEvent('auth_token', accountB);

    answer(json({ detail: 'expired' }, 401));

    expect(await pending).toMatchObject({ status: 0 });
    expect(sentMutations()).toEqual([`Bearer ${accountA}`]);
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(localStorage.getItem('auth_token')).toBe(accountB);
  });

  describe('during the transient backoff', () => {
    const SEARCH = '/chat/chats/search?q=secret';

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not repeat a GET as the account another tab signed in', async () => {
      await signIn(accountA, 'refresh-A');
      const answer = holdFirst(SEARCH);
      const pending = apiClient.get(SEARCH).catch((error: unknown) => error);
      answer(json({ detail: 'down' }, 503));
      await vi.advanceTimersByTimeAsync(500);
      storeFromOtherTab(accountB, 'refresh-B');
      storageEvent('auth_token', accountB);
      storageEvent('refresh_token', 'refresh-B');

      await vi.advanceTimersByTimeAsync(1000);

      expect(await pending).toMatchObject({ status: 0 });
      expect(sentTo(SEARCH)).toEqual([`Bearer ${accountA}`]);
      expectAccountBUntouched();
    });

    it('repeats a GET without a token after a sign-out in this tab', async () => {
      await signIn(accountA, 'refresh-A');
      const answer = holdFirst(SEARCH);
      const pending = apiClient.get(SEARCH).catch((error: unknown) => error);
      answer(json({ detail: 'down' }, 503));
      await vi.advanceTimersByTimeAsync(500);
      await authService.logout(() => {});
      await vi.advanceTimersByTimeAsync(1000);
      await authService.login({ username: 'b@example.com', password: 'password' });

      expect(await pending).toEqual({});
      expect(sentTo(SEARCH)).toEqual([`Bearer ${accountA}`, undefined]);
      expectAccountBUntouched();
    });
  });

  it('retries once with the token another tab rotated for the same account', async () => {
    const rotated = jwtFor('user-A', 'rotated');
    const started = startRefresh();
    await vi.waitFor(() => expect(answers.refresh).toBeDefined());
    storeFromOtherTab(rotated, 'rotated-refresh-A');

    answers.refresh!(json({ detail: 'invalid' }, 401));

    expect(await started).toEqual({});
    expect(sentMutations()).toEqual([`Bearer ${accountA}`, `Bearer ${rotated}`]);
    expect(localStorage.getItem('refresh_token')).toBe('rotated-refresh-A');
  });
});

describe('getValidToken', () => {
  it('reuses a cached access token that is not near expiry, without refreshing', async () => {
    const token = jwtWithExp(Math.floor(Date.now() / 1000) + 3600);
    await signIn(token, 'refresh-tok');

    await expect(apiClient.getValidToken()).resolves.toBe(token);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', jwtWithExp(Math.floor(Date.now() / 1000) - 10)],
    ['not a decodable JWT', 'opaque-garbage'],
  ])('refreshes when the cached access token is %s', async (_label, cached) => {
    await signIn(cached, 'refresh-tok');
    fetchMock.mockResolvedValueOnce(tokens('fresh', 'r2'));

    await expect(apiClient.getValidToken()).resolves.toBe('fresh');
    expect(authStorage.getToken()).toBe('fresh');
  });

  it('returns the cached token as-is when there is no refresh token', async () => {
    await signIn('whatever');

    await expect(apiClient.getValidToken()).resolves.toBe('whatever');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tears down the session and returns null when the refresh 401s', async () => {
    await signIn('opaque-garbage', 'refresh-tok');
    fetchMock.mockResolvedValueOnce(json({ message: 'dead' }, 401));

    await expect(apiClient.getValidToken()).resolves.toBeNull();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });
});

describe('renewTokenAtLaunch', () => {
  const jwtFor = (sub: string, exp: number) => `h.${btoa(JSON.stringify({ sub, exp }))}.s`;
  const inAnHour = Math.floor(Date.now() / 1000) + 3600;
  const expired = jwtFor('user-A', 1);
  const renewed = jwtFor('user-A', inAnHour);
  const paired = jwtFor('remote-user', inAnHour);
  let answerRefresh: (response: Response) => void;
  let failRefresh: (error: Error) => void;

  const sent = () =>
    fetchMock.mock.calls
      .filter(([url]) => !isRefresh(url))
      .map(([url, init]) => `${new URL(String(url)).pathname} ${bearerOf(init)}`);

  beforeEach(async () => {
    vi.useFakeTimers();
    await signIn(expired, 'refresh-A');
    fetchMock.mockImplementation((url) =>
      isRefresh(url)
        ? new Promise((resolve, reject) => {
            answerRefresh = resolve;
            failRefresh = reject;
          })
        : Promise.resolve(json({})),
    );
    useMachineStore.setState({
      machines: [{ id: 'm1', name: 'Remote', url: 'https://remote.test', pairing: null }],
      connections: { m1: { status: 'online' } },
    });
    storeMachineAccess('m1', { access_token: paired, expires_at: inAnHour });
    apiClient.renewTokenAtLaunch();
  });

  // The client outlives the test: leave no refresh running for the next one to join.
  afterEach(async () => {
    answerRefresh(json(null, 503));
    await vi.advanceTimersByTimeAsync(5000);
    vi.useRealTimers();
  });

  it('holds a GET for the one refresh and sends it with the new token', async () => {
    const pending = apiClient.get('/thing');
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual([]);

    answerRefresh(tokens(renewed, 'next-A'));

    await expect(pending).resolves.toEqual({});
    expect(sent()).toEqual([`/api/v1/thing Bearer ${renewed}`]);
    expect(fetchMock.mock.calls.filter(([url]) => isRefresh(url))).toHaveLength(1);
  });

  it.each([
    {
      name: 'a login',
      send: () => apiClient.postForm('/auth/jwt/login', new FormData()),
      bearer: undefined,
    },
    { name: 'a mutation', send: () => apiClient.patch('/thing', {}), bearer: expired },
    { name: 'getBlob', send: () => apiClient.getBlob('/thing'), bearer: expired },
    {
      name: 'openStream',
      send: () => apiClient.openStream('/thing', new AbortController().signal),
      bearer: expired,
    },
    {
      name: 'a paired-machine GET',
      send: () => getMachineClient('m1').get('/thing'),
      bearer: paired,
    },
  ])('sends $name at once', async ({ send, bearer }) => {
    void send();
    await vi.advanceTimersByTimeAsync(0);

    expect(sent()).toEqual([
      expect.stringMatching(bearer ? new RegExp(`Bearer ${bearer}$`) : / undefined$/),
    ]);
  });

  it('refuses a held GET once another account is stored', async () => {
    const pending = apiClient.get('/thing').catch((error: unknown) => error);
    await signIn(jwtFor('user-B', inAnHour), 'refresh-B');
    answerRefresh(tokens(renewed, 'next-A'));

    expect(await pending).toMatchObject({ status: 0 });
    expect(sent()).toEqual([]);
  });

  it('fails a held GET without sending it when the session has ended', async () => {
    onSessionExpired.mockImplementationOnce(() => void authStorage.clearAuth());
    const pending = apiClient.get('/thing').catch((error: unknown) => error);
    answerRefresh(json({ detail: 'invalid' }, 401));

    expect(await pending).toMatchObject({ message: 'Session expired' });
    expect(sent()).toEqual([]);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('fails a held GET without sending it when the user signs out meanwhile', async () => {
    const pending = apiClient.get('/thing').catch((error: unknown) => error);
    await authStorage.clearAuth();
    answerRefresh(tokens(renewed, 'next-A'));

    expect(await pending).toMatchObject({ message: 'Session expired' });
    expect(sent()).toEqual([]);
  });

  it('sends a held GET with the stored token when the refresh cannot reach the server', async () => {
    const pending = apiClient.get('/thing');
    failRefresh(new TypeError('Load failed'));

    await expect(pending).resolves.toEqual({});
    expect(sent()).toEqual([`/api/v1/thing Bearer ${expired}`]);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('holds a GET for no more than 5 s', async () => {
    void apiClient.get('/thing');
    await vi.advanceTimersByTimeAsync(4999);
    expect(sent()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);

    expect(sent()).toEqual([`/api/v1/thing Bearer ${expired}`]);
  });
});

describe('APIClient GET header timeout', () => {
  const hang = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted', 'AbortError')),
      );
    });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails a GET without headers after 20 s, but not a POST', async () => {
    fetchMock.mockImplementation(hang);
    const settled: string[] = [];
    const get = apiClient
      .get('/thing')
      .catch((error: { code: string }) => settled.push(error.code));
    void apiClient.post('/thing', {}).catch(() => settled.push('post'));

    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await get;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toEqual(['HEADER_TIMEOUT']);
  });

  it('lets a sandbox read answer after 25 s, but not a default GET', async () => {
    fetchMock.mockImplementation(
      (url, init) =>
        new Promise((resolve, reject) => {
          void hang(url, init).catch(reject);
          setTimeout(() => resolve(new Response('{"content":"text"}')), 25_000);
        }),
    );
    const read = sandboxService.getFileContent('s', 'a.txt');
    const settled: string[] = [];
    void apiClient.get('/thing').catch((error: { code: string }) => settled.push(error.code));

    await vi.advanceTimersByTimeAsync(21_000);
    expect(settled).toEqual(['HEADER_TIMEOUT']);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(read).resolves.toEqual({ content: 'text' });
  });

  it('fails an attachment download without headers after 20 s, but not a workspace zip', async () => {
    fetchMock.mockImplementation(hang);
    const settled: string[] = [];
    void apiClient
      .getBlob('/attachments/a1/download')
      .catch((error: { code: string }) => settled.push(error.code));
    void sandboxService.downloadZip('s').catch(() => settled.push('zip'));

    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(settled).toEqual(['HEADER_TIMEOUT']);
  });

  // Answers with headers at once; like a real body, it errors when the request is aborted
  const streamBody = (status = 200) => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    let sent: AbortSignal | null | undefined;
    const cancelled = vi.fn();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      sent = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => (body = controller),
        cancel: cancelled,
      });
      sent?.addEventListener('abort', () => body.error(sent?.reason));
      return new Response(stream, { status });
    });
    const encoder = new TextEncoder();
    return {
      send: (bytes: string | Uint8Array) =>
        body.enqueue(typeof bytes === 'string' ? encoder.encode(bytes) : bytes),
      end: () => body.close(),
      cancelled,
      isAborted: () => sent?.aborted,
    };
  };

  it('fails a GET whose body is silent for 20 s after the last chunk, and cancels it', async () => {
    const { send, cancelled } = streamBody();
    const settled: unknown[] = [];
    void apiClient.get('/thing').catch((error: unknown) => settled.push(error));

    await vi.advanceTimersByTimeAsync(15_000);
    send('{"id":');
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toEqual([]);
    expect(cancelled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual([expect.any(NetworkError)]);
    expect(settled[0]).toMatchObject({ code: 'HEADER_TIMEOUT' });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('leaves a slow body that keeps arriving alone, and still lets the caller abort it', async () => {
    const slow = streamBody();
    const result = apiClient.get('/thing');
    const bytes = new TextEncoder().encode('{"name":"é"}');
    const splitInsideCharacter = bytes.indexOf(0xc3) + 1;
    const chunks = [
      bytes.slice(0, 3),
      bytes.slice(3, splitInsideCharacter),
      bytes.slice(splitInsideCharacter, -1),
      bytes.slice(-1),
    ];
    for (const chunk of chunks) {
      await vi.advanceTimersByTimeAsync(15_000);
      slow.send(chunk);
    }
    await vi.advanceTimersByTimeAsync(15_000);
    slow.end();
    await expect(result).resolves.toEqual({ name: 'é' });
    expect(slow.cancelled).not.toHaveBeenCalled();

    const aborted = streamBody();
    const caller = new AbortController();
    const rejected = expect(apiClient.get('/thing', caller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(aborted.isAborted()).toBe(false);
    caller.abort();
    expect(aborted.isAborted()).toBe(true);
    await rejected;
  });

  it('leaves a POST whose body is silent pending until the body finishes', async () => {
    const { send, end } = streamBody();
    const settled = vi.fn();
    const result = apiClient.post('/thing', {});
    void result.then(settled, settled);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).not.toHaveBeenCalled();
    send('{"id":7}');
    end();
    await expect(result).resolves.toEqual({ id: 7 });
  });

  it('fails a GET whose error body is silent for 20 s with the timeout, not the status', async () => {
    streamBody(404);
    const settled: string[] = [];
    void apiClient.get('/thing').catch((error: { code: string }) => settled.push(error.code));

    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual(['HEADER_TIMEOUT']);
  });
});

import { describe, expect, it } from 'vitest';
import { parseCookieExport } from './cookieImport';

const NOW = 1_800_000_000;
const LATER = 1_900_000_000;

const NO_SKIPS = { expired: 0, partitioned: 0, isolated: 0, prefix: 0, samesite: 0, invalid: 0 };

function netscape(...lines: string[]): string {
  return lines.join('\n');
}

function jsonCookie(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'sid',
    value: 'v',
    domain: 'example.com',
    path: '/',
    secure: true,
    httpOnly: false,
    expirationDate: LATER,
    ...overrides,
  };
}

function parseJson(...cookies: Record<string, unknown>[]) {
  return parseCookieExport(JSON.stringify(cookies), NOW);
}

describe('parseCookieExport: cookies.txt', () => {
  it('maps #HttpOnly_, scope flags, session expiry, an empty value and CRLF lines', () => {
    const text = [
      '# Netscape HTTP Cookie File',
      '',
      `#HttpOnly_.Example.com\tTRUE\t/\tTRUE\t${LATER}\tsid\tabc`,
      'www.example.com\tFALSE\t/app\tfalse\t0\tempty\t',
      `.host.example.com\tfalse\t/\tTRUE\t${NOW}\told\tx`,
    ].join('\r\n');

    expect(parseCookieExport(text, NOW)).toEqual({
      ok: true,
      cookies: [
        {
          name: 'sid',
          value: 'abc',
          domain: '.example.com',
          path: '/',
          httpOnly: true,
          secure: true,
          expires: LATER,
        },
        {
          name: 'empty',
          value: '',
          domain: 'www.example.com',
          path: '/app',
          httpOnly: false,
          secure: false,
        },
      ],
      skipped: { ...NO_SKIPS, expired: 1 },
    });
  });

  it('rejects a bad boolean and a line without exactly seven fields', () => {
    expect(
      parseCookieExport(netscape('# c', `example.com\tTRUE\t/\tyes\t${LATER}\ta\tb`), NOW),
    ).toEqual({ ok: false, error: "Line 2 isn't a valid cookies.txt line." });
    expect(parseCookieExport(netscape(`example.com\tTRUE\t/\tTRUE\t${LATER}\ta`), NOW)).toEqual({
      ok: false,
      error: "Line 1 isn't a valid cookies.txt line.",
    });
    expect(
      parseCookieExport(netscape(`example.com\tTRUE\t/\tTRUE\t${LATER}\ta\tb\tc`), NOW),
    ).toEqual({ ok: false, error: "Line 1 isn't a valid cookies.txt line." });
  });
});

describe('parseCookieExport: JSON', () => {
  it('maps sameSite, hostOnly and expiry like the browser extension wrote them', () => {
    const result = parseJson(
      jsonCookie({ name: 'a', sameSite: 'no_restriction', hostOnly: false }),
      jsonCookie({ name: 'b', sameSite: null, domain: '.Example.com', hostOnly: true }),
      jsonCookie({ name: 'c', sameSite: 'unspecified', domain: '.example.com' }),
      jsonCookie({ name: 'd', session: true }),
      jsonCookie({ name: 'e', expirationDate: 0 }),
    );

    expect(result).toEqual({
      ok: true,
      cookies: [
        expect.objectContaining({ name: 'a', domain: '.example.com', sameSite: 'None' }),
        expect.objectContaining({ name: 'b', domain: 'example.com', expires: LATER }),
        expect.objectContaining({ name: 'c', domain: '.example.com' }),
        expect.objectContaining({ name: 'd', domain: 'example.com' }),
      ],
      skipped: { ...NO_SKIPS, expired: 1 },
    });
    if (!result.ok) return;
    expect('sameSite' in result.cookies[1]!).toBe(false);
    expect('sameSite' in result.cookies[2]!).toBe(false);
    expect('expires' in result.cookies[3]!).toBe(false);
  });

  it('skips partitioned and isolated cookies and rejects an unknown partitionKey shape', () => {
    expect(
      parseJson(
        jsonCookie({ partitionKey: null, firstPartyDomain: '' }),
        jsonCookie({ partitionKey: { topLevelSite: 'https://example.com' } }),
        jsonCookie({ partitionKey: 'https://example.com' }),
        jsonCookie({ firstPartyDomain: 'x' }),
      ),
    ).toEqual({
      ok: true,
      cookies: [expect.objectContaining({ name: 'sid' })],
      skipped: { ...NO_SKIPS, partitioned: 2, isolated: 1 },
    });
    expect(parseJson(jsonCookie(), jsonCookie({ partitionKey: {} }))).toEqual({
      ok: false,
      error: 'Cookie 2 has an invalid or unsupported “partitionKey”.',
    });
  });

  it('blocks a wrong-typed firstPartyDomain even beside a partitionKey', () => {
    expect(
      parseJson(jsonCookie({ partitionKey: 'https://example.com', firstPartyDomain: 1 })),
    ).toEqual({ ok: false, error: 'Cookie 1 has an invalid or unsupported “firstPartyDomain”.' });
  });

  it('skips a cookie whose value holds a lone surrogate', () => {
    expect(parseJson(jsonCookie({ value: 'a\ud83d' }), jsonCookie({ name: 'ok' }))).toEqual({
      ok: true,
      cookies: [expect.objectContaining({ name: 'ok' })],
      skipped: { ...NO_SKIPS, invalid: 1 },
    });
  });

  it('skips prefix, SameSite and invalid cookies', () => {
    expect(
      parseJson(
        jsonCookie({ name: '__Host-a', domain: '.example.com' }),
        jsonCookie({ name: '__host-b', path: '/app' }),
        jsonCookie({ name: '__Secure-c', secure: false }),
        jsonCookie({ name: 'd', sameSite: 'None', secure: false }),
        jsonCookie({ name: 'e', domain: 'a..b.com' }),
        jsonCookie({ name: '__Host-ok' }),
      ),
    ).toEqual({
      ok: true,
      cookies: [expect.objectContaining({ name: '__Host-ok', domain: 'example.com' })],
      skipped: { ...NO_SKIPS, prefix: 3, samesite: 1, invalid: 1 },
    });
  });

  it('rejects a Playwright storage state', () => {
    expect(parseCookieExport(JSON.stringify({ cookies: [], origins: [] }), NOW)).toEqual({
      ok: false,
      error: 'This is a Playwright storage state. Export cookies with a browser extension instead.',
    });
  });
});

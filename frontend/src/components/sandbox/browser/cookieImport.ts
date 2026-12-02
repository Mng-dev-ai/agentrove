import type { CookiesRequest, ImportCookie } from './browserInput';
import type { CookiesResultMessage } from './browserReducer';

// The backend's limits; frontend/src/test/cookieImport.json pins both sides.
export const MAX_COOKIES = 1000;
export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const LAST_COOKIE_EXPIRY = 253402300799;
export const MAX_COOKIE_BYTES = 4096;
export const MAX_DOMAIN_LENGTH = 253;
export const MAX_PATH_LENGTH = 1024;
const DOMAIN_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
// The backend's JSON decoder rejects the whole frame on an unpaired surrogate.
const LONE_SURROGATE = /\p{Cs}/u;

const JSON_KEYS = new Set([
  'name',
  'value',
  'domain',
  'hostOnly',
  'path',
  'secure',
  'httpOnly',
  'sameSite',
  'session',
  'expirationDate',
  'storeId',
  'id',
  'partitionKey',
  'firstPartyDomain',
]);

const SAME_SITE = new Map<string, ImportCookie['sameSite']>([
  ['strict', 'Strict'],
  ['lax', 'Lax'],
  ['none', 'None'],
  ['no_restriction', 'None'],
  ['unspecified', undefined],
]);

const HTTP_ONLY_PREFIX = '#HttpOnly_';

// The server already said nothing was applied for these.
export const NOTHING_APPLIED_CODES = new Set(['invalid_request', 'too_large']);

const UNSUPPORTED_EXPORT = "This isn't a supported cookie export.";
const STORAGE_STATE =
  'This is a Playwright storage state. Export cookies with a browser extension instead.';

export type SkipReason = 'expired' | 'partitioned' | 'isolated' | 'prefix' | 'samesite' | 'invalid';

export type ParsedExport =
  | { ok: true; cookies: ImportCookie[]; skipped: Record<SkipReason, number> }
  | { ok: false; error: string };

export interface CookieDomain {
  domain: string;
  cookies: ImportCookie[];
}

export type ImportRequest = Extract<CookiesRequest, { type: 'cookies_import' }>;

// What the dialog asks the pane for: one wire request, or a clear followed by an import.
export type CookiesAction =
  | CookiesRequest
  | {
      type: 'cookies_replace';
      clear: Extract<CookiesRequest, { type: 'cookies_clear' }>;
      import: ImportRequest;
    };

export interface CookiesOutcome {
  ok: boolean;
  message: string;
}

type Mapped = ImportCookie | SkipReason;

class StructuralError extends Error {}

function lineError(line: number): StructuralError {
  return new StructuralError(`Line ${line} isn't a valid cookies.txt line.`);
}

function fieldError(index: number, field: string): StructuralError {
  return new StructuralError(`Cookie ${index + 1} has an invalid or unsupported “${field}”.`);
}

function withScope(domain: string, includeSubdomains: boolean | undefined): string {
  const host = domain.replace(/^\./, '');
  if (includeSubdomains === undefined) return domain;
  return includeSubdomains ? `.${host}` : host;
}

function toExpiry(seconds: number, nowSeconds: number): number | 'expired' {
  return seconds <= nowSeconds ? 'expired' : Math.min(seconds, LAST_COOKIE_EXPIRY);
}

function finish(
  base: Omit<ImportCookie, 'expires' | 'sameSite'>,
  expires: number | 'expired' | undefined,
  sameSite: ImportCookie['sameSite'],
): Mapped {
  if (expires === 'expired') return 'expired';
  const cookie: ImportCookie = { ...base };
  if (expires !== undefined) cookie.expires = expires;
  if (sameSite !== undefined) cookie.sameSite = sameSite;
  return skipReason(cookie) ?? cookie;
}

function parseNetscapeLine(line: string, lineNumber: number, nowSeconds: number): Mapped {
  const httpOnly = line.startsWith(HTTP_ONLY_PREFIX);
  const fields = (httpOnly ? line.slice(HTTP_ONLY_PREFIX.length) : line).split('\t');
  if (fields.length !== 7) throw lineError(lineNumber);
  const [domain, scope, path, secure, expiry, name, value] = fields as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const flag = (text: string) => {
    const upper = text.toUpperCase();
    if (upper !== 'TRUE' && upper !== 'FALSE') throw lineError(lineNumber);
    return upper === 'TRUE';
  };
  const seconds = Number(expiry);
  if (!/^\d+(\.\d+)?$/.test(expiry) || !path.startsWith('/')) throw lineError(lineNumber);
  return finish(
    {
      name,
      value,
      domain: withScope(domain.toLowerCase(), flag(scope)),
      path,
      httpOnly,
      secure: flag(secure),
    },
    seconds === 0 ? undefined : toExpiry(seconds, nowSeconds),
    undefined,
  );
}

function parseNetscape(text: string, nowSeconds: number): Mapped[] {
  const mapped: Mapped[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || (line.startsWith('#') && !line.startsWith(HTTP_ONLY_PREFIX))) return;
    mapped.push(parseNetscapeLine(line, index + 1, nowSeconds));
  });
  return mapped;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonCookie(entry: unknown, index: number, nowSeconds: number): Mapped {
  if (!isRecord(entry)) throw new StructuralError(UNSUPPORTED_EXPORT);
  for (const key of Object.keys(entry)) {
    if (!JSON_KEYS.has(key)) throw fieldError(index, key);
  }
  const string = (key: string) => {
    const value = entry[key];
    if (typeof value !== 'string') throw fieldError(index, key);
    return value;
  };
  const boolean = (key: string) => {
    const value = entry[key];
    if (typeof value !== 'boolean') throw fieldError(index, key);
    return value;
  };
  const optional = <T>(key: string, read: (key: string) => T) =>
    entry[key] === undefined ? undefined : read(key);

  const hostOnly = optional('hostOnly', boolean);
  const path = string('path');
  if (!path.startsWith('/')) throw fieldError(index, 'path');
  const base = {
    name: string('name'),
    value: string('value'),
    domain: withScope(
      string('domain').toLowerCase(),
      hostOnly === undefined ? undefined : !hostOnly,
    ),
    path,
    httpOnly: boolean('httpOnly'),
    secure: boolean('secure'),
  };

  const session = optional('session', boolean);
  const expirationDate = optional('expirationDate', (key) => {
    const value = entry[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw fieldError(index, key);
    return value;
  });

  const sameSite = entry.sameSite ?? 'unspecified';
  if (typeof sameSite !== 'string' || !SAME_SITE.has(sameSite.toLowerCase())) {
    throw fieldError(index, 'sameSite');
  }

  const firstPartyDomain = optional('firstPartyDomain', string);
  const partitionKey = entry.partitionKey;
  if (partitionKey !== undefined && partitionKey !== null) {
    const site = isRecord(partitionKey) ? partitionKey.topLevelSite : partitionKey;
    if (typeof site !== 'string' || !site) throw fieldError(index, 'partitionKey');
    return 'partitioned';
  }
  if (firstPartyDomain) return 'isolated';

  return finish(
    base,
    session || expirationDate === undefined ? undefined : toExpiry(expirationDate, nowSeconds),
    SAME_SITE.get(sameSite.toLowerCase()),
  );
}

function validDomain(domain: string): boolean {
  const host = domain.replace(/^\./, '');
  return (
    host.length <= MAX_DOMAIN_LENGTH && host.split('.').every((label) => DOMAIN_LABEL.test(label))
  );
}

function hasInvalidCharacter(text: string): boolean {
  return (
    LONE_SURROGATE.test(text) || [...text].some((char) => char <= '\u001f' || char === '\u007f')
  );
}

function validCookieText(text: string): boolean {
  return !text.includes(';') && !hasInvalidCharacter(text);
}

function skipReason(cookie: ImportCookie): SkipReason | null {
  const name = cookie.name.toLowerCase();
  if (
    (name.startsWith('__host-') &&
      (!cookie.secure || cookie.path !== '/' || cookie.domain.startsWith('.'))) ||
    (name.startsWith('__secure-') && !cookie.secure)
  ) {
    return 'prefix';
  }
  if (cookie.sameSite === 'None' && !cookie.secure) return 'samesite';
  if (
    !validDomain(cookie.domain) ||
    !cookie.name ||
    !validCookieText(cookie.name) ||
    !validCookieText(cookie.value) ||
    new TextEncoder().encode(cookie.name + cookie.value).length > MAX_COOKIE_BYTES ||
    hasInvalidCharacter(cookie.path) ||
    cookie.path.length > MAX_PATH_LENGTH
  ) {
    return 'invalid';
  }
  return null;
}

function parseMapped(text: string, nowSeconds: number): Mapped[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return parseNetscape(text, nowSeconds);
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new StructuralError(UNSUPPORTED_EXPORT);
  }
  if (Array.isArray(json)) {
    return json.map((entry, index) => parseJsonCookie(entry, index, nowSeconds));
  }
  throw new StructuralError(
    isRecord(json) && 'cookies' in json ? STORAGE_STATE : UNSUPPORTED_EXPORT,
  );
}

export function parseCookieExport(text: string, nowSeconds: number): ParsedExport {
  let mapped: Mapped[];
  try {
    mapped = parseMapped(text, nowSeconds);
  } catch (error) {
    if (error instanceof StructuralError) return { ok: false, error: error.message };
    throw error;
  }
  const cookies: ImportCookie[] = [];
  const skipped: Record<SkipReason, number> = {
    expired: 0,
    partitioned: 0,
    isolated: 0,
    prefix: 0,
    samesite: 0,
    invalid: 0,
  };
  for (const entry of mapped) {
    if (typeof entry === 'string') skipped[entry] += 1;
    else cookies.push(entry);
  }
  return { ok: true, cookies, skipped };
}

export function groupByDomain(cookies: ImportCookie[]): CookieDomain[] {
  const groups = new Map<string, ImportCookie[]>();
  for (const cookie of cookies) {
    const group = groups.get(cookie.domain);
    if (group) group.push(cookie);
    else groups.set(cookie.domain, [cookie]);
  }
  return [...groups]
    .map(([domain, members]) => ({ domain, cookies: members }))
    .sort((a, b) => a.domain.replace(/^\./, '').localeCompare(b.domain.replace(/^\./, '')));
}

export function count(n: number, singular: string, plural: string): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : plural}`;
}

function importOutcome(cookies: ImportCookie[], stored: number, dropped: number[]): CookiesOutcome {
  if (stored === 0) {
    return {
      ok: false,
      message:
        cookies.length === 1
          ? 'The browser rejected the cookie.'
          : `The browser rejected all ${cookies.length.toLocaleString()} cookies.`,
    };
  }
  const rejected = new Set(dropped);
  const session = cookies.filter(
    (cookie, index) => cookie.expires === undefined && !rejected.has(index),
  ).length;
  let message = `Imported ${count(stored, 'cookie', 'cookies')}.`;
  if (rejected.size) message += ` ${rejected.size.toLocaleString()} rejected by the browser.`;
  if (session === 1) message += ' 1 is a session cookie and lasts until the browser restarts.';
  else if (session) {
    message += ` ${session.toLocaleString()} are session cookies and last until the browser restarts.`;
  }
  return { ok: true, message };
}

// A null result means the socket closed before the server answered.
export function cookiesOutcome(
  request: CookiesRequest,
  result: CookiesResultMessage | null,
): CookiesOutcome {
  const isImport = request.type === 'cookies_import';
  if (!result) {
    return {
      ok: false,
      message: isImport
        ? 'Connection lost; the import may be partial.'
        : 'Connection lost; cookies may not have been cleared.',
    };
  }
  if ('error' in result) {
    const checkSite = isImport && !NOTHING_APPLIED_CODES.has(result.error.code);
    return {
      ok: false,
      message: checkSite
        ? `${result.error.message} Check the site before importing again.`
        : result.error.message,
    };
  }
  if (request.type === 'cookies_clear') {
    return { ok: true, message: 'Cleared all browser cookies.' };
  }
  const { stored, dropped } = 'stored' in result ? result : { stored: 0, dropped: [] };
  return importOutcome(request.cookies, stored, dropped);
}

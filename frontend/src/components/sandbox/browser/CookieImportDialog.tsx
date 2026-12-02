import { useRef, useState, type ChangeEvent } from 'react';
import { Search, X } from 'lucide-react';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { DialogError } from '@/components/ui/shared/DialogError/DialogError';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Input } from '@/components/ui/primitives/Input/Input';
import {
  SegmentedControl,
  type SegmentOption,
} from '@/components/ui/primitives/SegmentedControl/SegmentedControl';
import { Textarea } from '@/components/ui/primitives/Textarea/Textarea';
import type { ImportCookie } from './browserInput';
import {
  count,
  groupByDomain,
  MAX_COOKIES,
  MAX_MESSAGE_BYTES,
  parseCookieExport,
  type CookieDomain,
  type CookiesAction,
  type ImportRequest,
  type SkipReason,
} from './cookieImport';
import styles from './CookieImportDialog.module.scss';

const SKIP_LABELS: Record<SkipReason, string> = {
  expired: 'expired',
  partitioned: 'partitioned',
  isolated: 'isolated',
  prefix: 'prefix rules',
  samesite: 'SameSite=None without Secure',
  invalid: 'invalid',
};

const CLEAR_MESSAGE =
  "Clear every cookie in this workspace's browser? Sessions kept in site storage and copies the agent made are not removed.";

const REPLACE_MESSAGE =
  "Remove every cookie in this workspace's browser, then import the selected cookies? Sessions kept in site storage and copies the agent made are not removed.";

type ImportMode = 'add' | 'replace';

const MODE_OPTIONS: SegmentOption<ImportMode>[] = [
  { value: 'add', label: 'Add to existing' },
  { value: 'replace', label: 'Replace all' },
];

const MODE_HELP: Record<ImportMode, string> = {
  add: 'Cookies already in the browser are kept; one with the same name, domain and path is updated.',
  replace: "Every cookie now in this workspace's browser is removed first.",
};

interface CookieExport {
  domains: CookieDomain[];
  total: number;
  skipped: Record<SkipReason, number>;
}

interface CookieImportDialogProps {
  onClose: () => void;
  pending: CookiesAction['type'] | null;
  // Resolves to the error to show inline, or null on success (the pane closes the dialog).
  onSubmit: (action: CookiesAction) => Promise<string | null>;
}

function skippedText(skipped: Record<SkipReason, number>): string | null {
  const parts = (Object.keys(SKIP_LABELS) as SkipReason[])
    .filter((reason) => skipped[reason] > 0)
    .map((reason) => `${skipped[reason].toLocaleString()} ${SKIP_LABELS[reason]}`);
  const total = Object.values(skipped).reduce((sum, n) => sum + n, 0);
  return total ? `skipped ${total.toLocaleString()}: ${parts.join(', ')}` : null;
}

function hostOf(group: CookieDomain): string {
  return group.domain.replace(/^\./, '');
}

function matches(group: CookieDomain, query: string): boolean {
  return (
    hostOf(group).toLowerCase().includes(query) ||
    group.cookies.some((cookie) => cookie.name.toLowerCase().includes(query))
  );
}

function initialSelection(domains: CookieDomain[]): ReadonlySet<string> {
  const hosts = new Set(domains.map(hostOf));
  return new Set(hosts.size === 1 ? domains.map((group) => group.domain) : []);
}

export function CookieImportDialog({ onClose, pending, onSubmit }: CookieImportDialogProps) {
  const [cookieExport, setCookieExport] = useState<CookieExport | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<ImportMode>('add');
  const [confirmReplace, setConfirmReplace] = useState<ImportRequest | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Only the latest paste or file read may set the dialog's content.
  const readRef = useRef(0);

  const showText = (text: string) => {
    const parsed = parseCookieExport(text, Date.now() / 1000);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const domains = groupByDomain(parsed.cookies);
    setCookieExport({ domains, total: parsed.cookies.length, skipped: parsed.skipped });
    setSelected(initialSelection(domains));
    setQuery('');
    setError(null);
  };

  const handlePaste = (text: string) => {
    readRef.current += 1;
    showText(text);
  };

  const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const read = ++readRef.current;
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (read === readRef.current) setError("Couldn't read that file.");
      return;
    }
    if (read === readRef.current) showText(text);
  };

  const useAnotherExport = () => {
    readRef.current += 1;
    setCookieExport(null);
    setSelected(new Set());
    setError(null);
  };

  const submit = async (action: CookiesAction) => {
    setError(null);
    setError(await onSubmit(action));
  };

  const domains = cookieExport?.domains ?? [];
  const cookies: ImportCookie[] = domains
    .filter((group) => selected.has(group.domain))
    .flatMap((group) => group.cookies);

  const importSelected = () => {
    const request: ImportRequest = { type: 'cookies_import', id: crypto.randomUUID(), cookies };
    if (cookies.length > MAX_COOKIES) {
      setError(`Select at most ${MAX_COOKIES.toLocaleString('en-US')} cookies.`);
    } else if (new TextEncoder().encode(JSON.stringify(request)).length > MAX_MESSAGE_BYTES) {
      setError(
        `The selected cookies are larger than ${MAX_MESSAGE_BYTES / 1024 / 1024} MiB. Select fewer domains.`,
      );
    } else if (mode === 'replace') {
      setConfirmReplace(request);
    } else {
      void submit(request);
    }
  };

  const select = (next: ReadonlySet<string>) => {
    setSelected(next);
    setError(null);
  };

  const toggle = (domain: string) => {
    const next = new Set(selected);
    if (!next.delete(domain)) next.add(domain);
    select(next);
  };

  const busy = pending !== null;
  const needle = query.trim().toLowerCase();
  const visible = needle ? domains.filter((group) => matches(group, needle)) : domains;
  const allSelected = visible.length > 0 && visible.every((group) => selected.has(group.domain));

  const toggleVisible = () => {
    const next = new Set(selected);
    for (const group of visible) {
      if (allSelected) next.delete(group.domain);
      else next.add(group.domain);
    }
    select(next);
  };
  const skipped = cookieExport && skippedText(cookieExport.skipped);

  return (
    <BaseModal isOpen onClose={onClose} size="md" className={styles.dialog}>
      <ModalHeader title="Import cookies" onClose={onClose} />

      <div className={styles.body}>
        {cookieExport ? (
          <>
            <div className={styles.summary}>
              <p className={styles['summary-text']}>
                <span className={styles.text}>
                  {count(cookieExport.total, 'cookie', 'cookies')} read
                </span>
                {skipped && <span className={styles.meta}>{skipped}</span>}
              </p>
              <Button
                type="button"
                variant="link"
                size="sm"
                className={styles.replace}
                disabled={busy}
                onClick={useAnotherExport}
              >
                Use another export
              </Button>
            </div>
            {domains.length > 0 && (
              <div className={styles.domains}>
                <div className={styles.filter}>
                  <Search className={styles['filter-icon']} />
                  <Input
                    variant="unstyled"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search domains or cookie names"
                    aria-label="Search cookies"
                    className={styles['filter-input']}
                  />
                  {query && (
                    <Button
                      variant="unstyled"
                      type="button"
                      onClick={() => setQuery('')}
                      aria-label="Clear search"
                      className={styles['filter-clear']}
                    >
                      <X className={styles['filter-icon']} />
                    </Button>
                  )}
                </div>
                <label className={styles['select-all']}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={allSelected}
                    disabled={busy || visible.length === 0}
                    onChange={toggleVisible}
                  />
                  <span>Select all</span>
                </label>
                <div className={styles['domain-list']}>
                  {visible.length === 0 && (
                    <p className={styles['no-match']}>No domains or cookies match</p>
                  )}
                  {visible.map((group) => {
                    const host = hostOf(group);
                    const scope = group.domain.startsWith('.')
                      ? 'and subdomains'
                      : 'this host only';
                    return (
                      <label key={group.domain} className={styles['domain-row']} title={host}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={selected.has(group.domain)}
                          disabled={busy}
                          onChange={() => toggle(group.domain)}
                        />
                        <span className={styles.domain}>{host}</span>{' '}
                        <span className={styles.scope}>
                          {scope} · {group.cookies.length.toLocaleString()}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            <div>
              <div className={styles.mode}>
                <span className={styles.text}>Existing cookies</span>
                <SegmentedControl
                  options={MODE_OPTIONS.map((option) => ({ ...option, disabled: busy }))}
                  value={mode}
                  onChange={setMode}
                  size="sm"
                />
              </div>
              <p className={styles.meta}>{MODE_HELP[mode]}</p>
            </div>
            <DialogError error={error} className={styles.error} />
            <div className={styles.warning}>
              <p className={styles['warning-text']}>
                The agent in this workspace can use and read these sessions.
              </p>
              <p className={styles.meta}>Importing takes control of the browser from the agent.</p>
            </div>
          </>
        ) : (
          <>
            <p className={styles.text}>
              Paste or choose a cookie export from a browser extension (JSON or cookies.txt).
            </p>
            <Textarea
              value=""
              onChange={(e) => handlePaste(e.target.value)}
              placeholder="Paste exported cookies here"
              aria-label="Exported cookies"
              rows={5}
              spellCheck={false}
              disabled={busy}
              className={styles.paste}
            />
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                Choose file
              </Button>
              <Input
                ref={fileInputRef}
                type="file"
                accept=".json,.txt,application/json,text/plain"
                onChange={(e) => void handleFile(e)}
                variant="unstyled"
                className={styles['hidden-input']}
                aria-label="Cookie export file"
              />
            </div>
            <DialogError error={error} className={styles.error} />
          </>
        )}
      </div>

      <div className={styles.footer}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={styles['clear-button']}
          disabled={busy}
          isLoading={pending === 'cookies_clear'}
          loadingText="Clearing…"
          onClick={() => setConfirmClear(true)}
        >
          Clear all browser cookies
        </Button>
        <div className={styles.actions}>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={busy || cookies.length === 0}
            isLoading={pending === 'cookies_import' || pending === 'cookies_replace'}
            loadingText={pending === 'cookies_replace' ? 'Replacing…' : 'Importing…'}
            onClick={importSelected}
          >
            {!cookieExport
              ? 'Import'
              : mode === 'replace'
                ? `Replace with ${count(cookies.length, 'cookie', 'cookies')}`
                : `Import ${count(cookies.length, 'cookie', 'cookies')}`}
          </Button>
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmClear}
        onClose={() => setConfirmClear(false)}
        onConfirm={() => void submit({ type: 'cookies_clear', id: crypto.randomUUID() })}
        title="Clear browser cookies"
        message={CLEAR_MESSAGE}
        confirmLabel="Clear cookies"
        destructive
      />
      <ConfirmDialog
        isOpen={confirmReplace !== null}
        onClose={() => setConfirmReplace(null)}
        onConfirm={() => {
          if (!confirmReplace) return;
          void submit({
            type: 'cookies_replace',
            clear: { type: 'cookies_clear', id: crypto.randomUUID() },
            import: confirmReplace,
          });
        }}
        title="Replace browser cookies"
        message={REPLACE_MESSAGE}
        confirmLabel="Replace cookies"
        destructive
      />
    </BaseModal>
  );
}

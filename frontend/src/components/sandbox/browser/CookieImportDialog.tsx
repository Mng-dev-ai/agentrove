import { useRef, useState, type ChangeEvent } from 'react';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { DialogError } from '@/components/ui/shared/DialogError/DialogError';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Input } from '@/components/ui/primitives/Input/Input';
import { Textarea } from '@/components/ui/primitives/Textarea/Textarea';
import type { CookiesRequest, ImportCookie } from './browserInput';
import {
  count,
  groupByDomain,
  parseCookieExport,
  type CookieDomain,
  type SkipReason,
} from './cookieImport';
import styles from './CookieImportDialog.module.scss';

// Mirrors the backend's MAX_COOKIES and MAX_BROWSER_MESSAGE_BYTES.
const MAX_COOKIES = 1000;
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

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

interface CookieExport {
  domains: CookieDomain[];
  total: number;
  skipped: Record<SkipReason, number>;
}

interface CookieImportDialogProps {
  onClose: () => void;
  pending: CookiesRequest['type'] | null;
  // Resolves to the error to show inline, or null on success (the pane closes the dialog).
  onSubmit: (request: CookiesRequest) => Promise<string | null>;
}

function skippedText(skipped: Record<SkipReason, number>): string | null {
  const parts = (Object.keys(SKIP_LABELS) as SkipReason[])
    .filter((reason) => skipped[reason] > 0)
    .map((reason) => `${skipped[reason].toLocaleString()} ${SKIP_LABELS[reason]}`);
  const total = Object.values(skipped).reduce((sum, n) => sum + n, 0);
  return total ? `skipped ${total.toLocaleString()}: ${parts.join(', ')}` : null;
}

function initialSelection(domains: CookieDomain[]): ReadonlySet<string> {
  const hosts = new Set(domains.map((group) => group.domain.replace(/^\./, '')));
  return new Set(hosts.size === 1 ? domains.map((group) => group.domain) : []);
}

export function CookieImportDialog({ onClose, pending, onSubmit }: CookieImportDialogProps) {
  const [cookieExport, setCookieExport] = useState<CookieExport | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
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

  const replace = () => {
    readRef.current += 1;
    setCookieExport(null);
    setSelected(new Set());
    setError(null);
  };

  const submit = async (request: CookiesRequest) => {
    setError(null);
    setError(await onSubmit(request));
  };

  const domains = cookieExport?.domains ?? [];
  const cookies: ImportCookie[] = domains
    .filter((group) => selected.has(group.domain))
    .flatMap((group) => group.cookies);

  const importSelected = () => {
    const request: CookiesRequest = { type: 'cookies_import', id: crypto.randomUUID(), cookies };
    if (cookies.length > MAX_COOKIES) {
      setError('Select at most 1,000 cookies.');
    } else if (new TextEncoder().encode(JSON.stringify(request)).length > MAX_MESSAGE_BYTES) {
      setError('The selected cookies are larger than 2 MiB. Select fewer domains.');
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
  const allSelected = domains.length > 0 && selected.size === domains.length;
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
                onClick={replace}
              >
                Replace
              </Button>
            </div>
            {domains.length > 0 && (
              <div className={styles.domains}>
                <label className={styles['select-all']}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={allSelected}
                    disabled={busy}
                    onChange={() =>
                      select(new Set(allSelected ? [] : domains.map((group) => group.domain)))
                    }
                  />
                  <span>Select all</span>
                </label>
                <div className={styles['domain-list']}>
                  {domains.map((group) => {
                    const host = group.domain.replace(/^\./, '');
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
            isLoading={pending === 'cookies_import'}
            loadingText="Importing…"
            onClick={importSelected}
          >
            {cookieExport ? `Import ${count(cookies.length, 'cookie', 'cookies')}` : 'Import'}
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
    </BaseModal>
  );
}

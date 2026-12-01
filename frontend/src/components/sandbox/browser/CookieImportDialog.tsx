import { useRef, useState, type ChangeEvent } from 'react';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { DialogFooter } from '@/components/ui/shared/DialogFooter/DialogFooter';
import { DialogError } from '@/components/ui/shared/DialogError/DialogError';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { Button } from '@/components/ui/primitives/Button/Button';
import { FieldMessage } from '@/components/ui/primitives/FieldMessage/FieldMessage';
import { Input } from '@/components/ui/primitives/Input/Input';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { Textarea } from '@/components/ui/primitives/Textarea/Textarea';
import type { BrowserClientMessage, CookiesRequest, ImportCookie } from './browserInput';
import type { CookiesResultMessage } from './browserReducer';
import {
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

// The server already said nothing was applied for these.
const NOTHING_APPLIED_CODES = new Set(['invalid_request', 'too_large']);

const CLEAR_MESSAGE =
  "Clear every cookie in this workspace's browser? Sessions kept in site storage and copies the agent made are not removed.";

type Step =
  | { kind: 'input'; error: string | null }
  | {
      kind: 'select';
      domains: CookieDomain[];
      total: number;
      skipped: Record<SkipReason, number>;
      selected: ReadonlySet<string>;
      limitError: string | null;
    }
  | { kind: 'pending'; label: string }
  | { kind: 'imported'; stored: number; rejected: number; session: number }
  | { kind: 'cleared' }
  | { kind: 'failed'; message: string; checkSite: boolean };

interface CookieImportDialogProps {
  onClose: () => void;
  requestCookies: (request: CookiesRequest) => Promise<CookiesResultMessage>;
  send: (message: BrowserClientMessage) => void;
}

function count(n: number, singular: string, plural: string): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : plural}`;
}

function skippedLine(skipped: Record<SkipReason, number>): string | null {
  const parts = (Object.keys(SKIP_LABELS) as SkipReason[])
    .filter((reason) => skipped[reason] > 0)
    .map((reason) => `${skipped[reason]} ${SKIP_LABELS[reason]}`);
  const total = Object.values(skipped).reduce((sum, n) => sum + n, 0);
  return total ? `Skipped ${total}: ${parts.join(', ')}.` : null;
}

export function CookieImportDialog({ onClose, requestCookies, send }: CookieImportDialogProps) {
  const [step, setStep] = useState<Step>({ kind: 'input', error: null });
  const [confirmClear, setConfirmClear] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const readExport = (text: string) => {
    const parsed = parseCookieExport(text, Date.now() / 1000);
    setStep(
      parsed.ok
        ? {
            kind: 'select',
            domains: groupByDomain(parsed.cookies),
            total: parsed.cookies.length,
            skipped: parsed.skipped,
            selected: new Set(),
            limitError: null,
          }
        : { kind: 'input', error: parsed.error },
    );
  };

  const handleFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) readExport(await file.text());
  };

  const run = async (
    request: CookiesRequest,
    label: string,
    connectionLost: string,
    onResult: (result: CookiesResultMessage) => Step,
  ) => {
    setStep({ kind: 'pending', label });
    try {
      const result = await requestCookies(request);
      setStep(
        'error' in result
          ? {
              kind: 'failed',
              message: result.error.message,
              checkSite:
                request.type === 'cookies_import' && !NOTHING_APPLIED_CODES.has(result.error.code),
            }
          : onResult(result),
      );
    } catch {
      setStep({ kind: 'failed', message: connectionLost, checkSite: false });
    }
  };

  const importSelected = () => {
    if (step.kind !== 'select') return;
    const cookies: ImportCookie[] = step.domains
      .filter((group) => step.selected.has(group.domain))
      .flatMap((group) => group.cookies);
    const request: CookiesRequest = { type: 'cookies_import', id: crypto.randomUUID(), cookies };
    const limitError =
      cookies.length > MAX_COOKIES
        ? 'Select at most 1,000 cookies.'
        : new TextEncoder().encode(JSON.stringify(request)).length > MAX_MESSAGE_BYTES
          ? 'The selected cookies are larger than 2 MiB. Select fewer domains.'
          : null;
    if (limitError) {
      setStep({ ...step, limitError });
      return;
    }
    void run(request, 'Importing…', 'Connection lost; the import may be partial.', (result) => {
      const dropped = new Set('dropped' in result ? result.dropped : []);
      return {
        kind: 'imported',
        stored: 'stored' in result ? result.stored : 0,
        rejected: dropped.size,
        session: cookies.filter(
          (cookie, index) => cookie.expires === undefined && !dropped.has(index),
        ).length,
      };
    });
  };

  const clearAll = () =>
    void run(
      { type: 'cookies_clear', id: crypto.randomUUID() },
      'Clearing cookies…',
      'Connection lost; cookies may not have been cleared.',
      () => ({ kind: 'cleared' }),
    );

  const select = (selected: ReadonlySet<string>) => {
    if (step.kind === 'select') setStep({ ...step, selected, limitError: null });
  };

  const toggle = (domain: string) => {
    if (step.kind !== 'select') return;
    const selected = new Set(step.selected);
    if (!selected.delete(domain)) selected.add(domain);
    select(selected);
  };

  const domains = step.kind === 'select' ? step.domains : [];
  const selectedCount =
    step.kind === 'select'
      ? domains
          .filter((group) => step.selected.has(group.domain))
          .reduce((sum, group) => sum + group.cookies.length, 0)
      : 0;
  const allSelected = step.kind === 'select' && step.selected.size === domains.length;

  return (
    <BaseModal isOpen onClose={onClose} size="md" className={styles.dialog}>
      <ModalHeader title="Import cookies" onClose={onClose} />

      {step.kind === 'input' && (
        <>
          <div className={styles.body}>
            <p className={styles.text}>
              Paste or choose a cookie export from a browser extension (JSON or cookies.txt).
            </p>
            <Textarea
              value=""
              onChange={(e) => readExport(e.target.value)}
              placeholder="Paste exported cookies here"
              aria-label="Exported cookies"
              rows={5}
              spellCheck={false}
              className={styles.paste}
            />
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
              >
                Choose file…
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
            <DialogError error={step.error} className={styles.error} />
          </div>
          <div className={styles.footer}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={styles['clear-button']}
              onClick={() => setConfirmClear(true)}
            >
              Clear all browser cookies…
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {step.kind === 'select' && (
        <>
          <div className={styles.body}>
            <div>
              <p className={styles.text}>
                {count(step.total, 'cookie', 'cookies')} for{' '}
                {count(domains.length, 'domain', 'domains')}.
              </p>
              {skippedLine(step.skipped) && (
                <p className={styles.meta}>{skippedLine(step.skipped)}</p>
              )}
            </div>
            {domains.length > 0 && (
              <div className={styles.domains}>
                <label className={styles['select-all']}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={allSelected}
                    onChange={() =>
                      select(new Set(allSelected ? [] : domains.map((group) => group.domain)))
                    }
                  />
                  <span>Select all</span>
                </label>
                <div className={styles['domain-list']}>
                  {domains.map((group) => {
                    const host = group.domain.replace(/^\./, '');
                    const scope = group.domain.startsWith('.') ? 'and subdomains' : 'only';
                    return (
                      <label key={group.domain} className={styles['domain-row']} title={host}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={step.selected.has(group.domain)}
                          onChange={() => toggle(group.domain)}
                        />
                        <span className={styles.domain}>{host}</span>{' '}
                        <span className={styles.scope}>
                          {scope} · {group.cookies.length}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            {step.limitError && (
              <FieldMessage variant="error" className={styles['limit-error']}>
                {step.limitError}
              </FieldMessage>
            )}
            <div className={styles.warning}>
              <p className={styles['warning-text']}>
                The agent in this workspace can use and read these sessions.
              </p>
              <p className={styles.meta}>Importing takes control of the browser from the agent.</p>
            </div>
          </div>
          <DialogFooter
            onCancel={onClose}
            onSave={importSelected}
            saveLabel={`Import ${count(selectedCount, 'cookie', 'cookies')}`}
            disabled={selectedCount === 0}
          />
        </>
      )}

      {step.kind === 'pending' && (
        <div className={styles.body}>
          <p className={styles.pending}>
            <Spinner size="sm" />
            {step.label}
          </p>
        </div>
      )}

      {step.kind === 'imported' && (
        <>
          <div className={styles.body}>
            <div className={styles.result}>
              <p className={styles.text}>Imported {count(step.stored, 'cookie', 'cookies')}.</p>
              {step.rejected > 0 && (
                <p className={styles.meta}>
                  {step.rejected === 1
                    ? '1 was rejected by the browser.'
                    : `${step.rejected} were rejected by the browser.`}
                </p>
              )}
              {step.session > 0 && (
                <p className={styles.meta}>
                  {step.session === 1
                    ? '1 is a session cookie and lasts until the browser restarts.'
                    : `${step.session} are session cookies and last until the browser restarts.`}
                </p>
              )}
            </div>
          </div>
          <div className={styles.footer}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => send({ type: 'reload' })}
            >
              Reload page
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => send({ type: 'release' })}
            >
              Release to agent
            </Button>
            <Button type="button" variant="primary" size="sm" onClick={onClose}>
              Done
            </Button>
          </div>
        </>
      )}

      {(step.kind === 'cleared' || step.kind === 'failed') && (
        <>
          <div className={styles.body}>
            {step.kind === 'cleared' ? (
              <p className={styles.text}>Cleared all browser cookies.</p>
            ) : (
              <div className={styles.result}>
                <DialogError error={step.message} className={styles.error} />
                {step.checkSite && (
                  <p className={styles.meta}>Check the site before importing again.</p>
                )}
              </div>
            )}
          </div>
          <div className={styles.footer}>
            <Button type="button" variant="primary" size="sm" onClick={onClose}>
              Done
            </Button>
          </div>
        </>
      )}

      <ConfirmDialog
        isOpen={confirmClear}
        onClose={() => setConfirmClear(false)}
        onConfirm={clearAll}
        title="Clear browser cookies"
        message={CLEAR_MESSAGE}
        confirmLabel="Clear cookies"
        destructive
      />
    </BaseModal>
  );
}

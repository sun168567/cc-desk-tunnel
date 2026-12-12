import { useEffect, useState } from 'react';
import { Check, KeyRound, Trash2 } from 'lucide-react';
import type { AccountState } from '@cc-desk-tunnel/protocol';
import { type T, useT } from './i18n.ts';
import type { ProxyClient } from './client.ts';
import { Row } from './ui.tsx';
import { dollars } from './UsagePanel.tsx';

type Act = (command: Parameters<ProxyClient['request']>[0]) => Promise<boolean>;

// What a pasted API key looks like is told beside the field as it is pasted; the service checks it again. A key
// still being typed is let be.
export function apiKeyMisfit(t: T, key: string) {
  if (!key) return null;
  if (key.startsWith('sk-ant-oat')) return t('service:account.apiKeyIsToken');
  if (key.startsWith('sk-ant-admin')) return t('service:account.apiKeyIsAdmin');
  return key.startsWith('sk-ant-api') || 'sk-ant-api'.startsWith(key)
    ? null
    : t('service:account.apiKeyInvalid');
}

// Which credential the service starts Claude Code with, offered once there are two to choose from. It is read as
// each run or terminal starts: one already going keeps what it started with.
export function CredentialSwitch({
  account,
  act,
  working,
}: {
  account: AccountState;
  act: Act;
  working: boolean;
}) {
  const t = useT();
  const use = account.use ?? 'subscription';
  return (
    <Row
      title={t('account:credential.use')}
      detail={t('account:credential.useDetail')}
      help="account#api-key"
    >
      <div className="segmented" role="group" aria-label={t('account:credential.use')}>
        {(['subscription', 'api-key'] as const).map((choice) => (
          <button
            type="button"
            key={choice}
            aria-pressed={use === choice}
            disabled={working}
            onClick={() => {
              if (use !== choice) void act({ type: 'account.use', use: choice });
            }}
          >
            {choice === 'api-key'
              ? t('account:credential.apiKeyBilled')
              : t('account:credential.subscription')}
          </button>
        ))}
      </div>
    </Row>
  );
}

// The API key the service keeps: added, replaced or removed here, shown by its last characters only.
export function ApiKeyCard({
  account,
  act,
  working,
}: {
  account: AccountState | null;
  act: Act;
  working: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const pasted = key.trim();
  const misfit = apiKeyMisfit(t, pasted);
  const saved = account?.apiKey;
  const used = account?.use === 'api-key';
  const close = () => {
    setKey('');
    setOpen(false);
  };
  return (
    <div className="card account-card">
      {saved && !open && (
        <Row title="API key" detail={used ? t('account:apiKey.inUse') : t('account:apiKey.saved')}>
          <span className="setting-value">
            <code>sk-ant-…{saved.hint}</code>
          </span>
        </Row>
      )}
      {!saved && !open && <p className="muted">{t('account:apiKey.intro')}</p>}
      {!open && !confirmRemove && (
        <div className="account-login-actions">
          <button
            type="button"
            className={`button ${saved ? 'secondary' : 'primary'}`}
            disabled={working || !account}
            onClick={() => setOpen(true)}
          >
            <KeyRound />
            {saved ? t('account:apiKey.replace') : t('account:apiKey.add')}
          </button>
          {saved && (
            <button
              type="button"
              className="button secondary"
              disabled={working}
              onClick={() => setConfirmRemove(true)}
            >
              <Trash2 />
              {t('account:apiKey.remove')}
            </button>
          )}
        </div>
      )}
      {saved && confirmRemove && (
        <div
          className="account-confirm"
          role="group"
          aria-label={t('account:apiKey.confirmRemove')}
        >
          <p>{used ? t('account:apiKey.removeUsed') : t('account:apiKey.removeKept')}</p>
          <button
            type="button"
            className="button secondary"
            disabled={working}
            onClick={() => setConfirmRemove(false)}
          >
            {t('common:cancel')}
          </button>
          <button
            type="button"
            className="button danger"
            disabled={working}
            onClick={() => {
              void act({ type: 'account.apiKey.remove' }).then(() => setConfirmRemove(false));
            }}
          >
            <Trash2 />
            {t('account:apiKey.remove')}
          </button>
        </div>
      )}
      {open && (
        <form
          className="account-login setup-token-login"
          aria-label={t('account:apiKey.formTitle')}
          onSubmit={(event) => {
            event.preventDefault();
            void act({ type: 'account.apiKey', key: pasted }).then((done) => {
              if (done) close();
            });
          }}
        >
          <p>{t('account:apiKey.where')}</p>
          <input
            type="password"
            aria-label="API key"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            placeholder="sk-ant-api03-…"
            aria-invalid={!!misfit}
            autoComplete="new-password"
            spellCheck={false}
            maxLength={1024}
            required
          />
          {misfit && (
            <p className="error-text" role="alert">
              {misfit}
            </p>
          )}
          <p className="muted">{t('account:apiKey.kept')}</p>
          <div className="account-login-actions">
            <button type="button" className="button secondary" disabled={working} onClick={close}>
              {t('common:cancel')}
            </button>
            <button className="button primary" disabled={working || !pasted || !!misfit}>
              <Check />
              {working ? t('account:login.saving') : t('account:login.saveUse')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

// In the quota's place while an API key is used: no plan quota applies, what was spent does. The figures are Claude
// Code's estimates at API prices from the call log, which does not tell the credentials apart.
export function ApiKeyBilling({ client }: { client: ProxyClient }) {
  const t = useT();
  const [spent, setSpent] = useState<{ today: number; week: number } | null>(null);
  useEffect(() => {
    let current = true;
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const since = (from: Date) =>
      client
        .fetch({
          type: 'usage.query',
          from: from.toISOString(),
          limit: 1,
          bucketMinutes: 1440,
          offsetMinutes: -new Date().getTimezoneOffset(),
        })
        .then((page) => page.totals.costUsd);
    void Promise.all([since(midnight), since(new Date(Date.now() - 7 * 86_400_000))]).then(
      ([today, week]) => {
        if (current) setSpent({ today, week });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [client]);
  return (
    <>
      <p>{t('account:billing.noQuota')}</p>
      <Row title={t('account:billing.today')}>
        <span className="setting-value">{spent ? dollars(spent.today) : '—'}</span>
      </Row>
      <Row title={t('account:billing.week')}>
        <span className="setting-value">{spent ? dollars(spent.week) : '—'}</span>
      </Row>
      <p className="muted">{t('account:billing.estimate')}</p>
    </>
  );
}

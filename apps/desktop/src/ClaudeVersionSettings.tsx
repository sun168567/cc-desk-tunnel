import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ClaudeUse, ClaudeUses } from '@cc-desk-tunnel/protocol';
import { say, useT } from './i18n.ts';
import type { ProxyClient } from './client.ts';
import { Row, SettingsHeading } from './ui.tsx';

const versionPattern = /^\d+\.\d+\.\d+$/;

// The Claude Code versions of the service: the bundled one, and a custom one the user installs beside it and chooses
// for conversations or terminals. Installing goes on in the service; every window follows it.
export default function ClaudeVersionSettings({ client }: { client: ProxyClient }) {
  const t = useT();
  const versions = useSyncExternalStore(
    client.subscribe,
    () => client.getSnapshot().claudeVersions,
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [typed, setTyped] = useState('');
  useEffect(() => {
    client
      .fetch({ type: 'claude.versions.get', check: true })
      .catch((error: Error) => setFailure(error.message));
  }, [client]);
  async function send(command: Parameters<ProxyClient['fetch']>[0]) {
    setFailure(null);
    setSending(true);
    try {
      await client.fetch(command);
      return true;
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t('settings:saveFailed'));
      return false;
    } finally {
      setSending(false);
    }
  }
  if (!versions)
    return failure ? (
      <p className="error-text" role="alert">
        {failure}
      </p>
    ) : null;
  const { bundled, custom, latest, uses, state } = versions;
  const working = state === 'installing' || state === 'checking';
  const busy = sending || working;
  const wanted = typed.trim();
  const option = (use: keyof ClaudeUses, title: string, detail: string) => (
    <Row title={title} detail={detail}>
      <select
        aria-label={title}
        disabled={busy || !custom}
        value={uses[use]}
        onChange={({ target }) => {
          const value = target.value as ClaudeUse;
          void send({
            type: 'claude.versions.use',
            uses: use === 'chat' ? { chat: value } : { terminal: value },
          });
        }}
      >
        <option value="bundled">
          {t('settings:claudeVersions.bundledOption', { version: bundled ?? '—' })}
        </option>
        {custom && (
          <option value="custom">
            {t('settings:claudeVersions.customOption', { version: custom })}
          </option>
        )}
      </select>
    </Row>
  );
  return (
    <>
      <SettingsHeading help="settings#version">
        {t('settings:claudeVersions.heading')}
      </SettingsHeading>
      <p className="muted page-section-note">
        {t(
          versions.available
            ? 'settings:claudeVersions.intro'
            : 'settings:claudeVersions.unavailable',
        )}
      </p>
      {(failure || state === 'failed') && (
        <p className="error-text" role="alert">
          {failure ?? (versions.detail ? say(versions.detail) : '')}
        </p>
      )}
      {state === 'installing' && (
        <p className="muted page-section-note" role="status">
          {versions.target
            ? t('settings:claudeVersions.installing', { version: versions.target })
            : t('settings:claudeVersions.checking')}
        </p>
      )}
      <div className="settings-list card">
        <Row
          title={t('settings:claudeVersions.bundled')}
          detail={t('settings:claudeVersions.bundledDetail')}
        >
          <span className="setting-value">{bundled ?? '—'}</span>
        </Row>
        {versions.available && (
          <>
            <Row
              title={t('settings:claudeVersions.custom')}
              detail={t('settings:claudeVersions.customDetail')}
            >
              <span className="setting-actions">
                {/* Whether one is installed reads at a glance, as a state beside the row. */}
                <span
                  className={`claude-version-state${state === 'installing' ? ' installing' : custom ? ' installed' : ''}`}
                >
                  {state === 'installing'
                    ? t('settings:claudeVersions.installingState')
                    : custom
                      ? t('settings:claudeVersions.installed', { version: custom })
                      : t('settings:claudeVersions.none')}
                </span>
                {custom && (
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => void send({ type: 'claude.versions.remove' })}
                  >
                    {t('settings:claudeVersions.remove')}
                  </button>
                )}
              </span>
            </Row>
            <Row
              title={t('settings:claudeVersions.latest')}
              detail={
                state === 'checking'
                  ? t('settings:claudeVersions.checking')
                  : latest
                    ? t('settings:claudeVersions.latestDetail', { version: latest })
                    : t('settings:claudeVersions.latestUnknown')
              }
            >
              <button
                type="button"
                className="button primary"
                disabled={busy || (!!latest && latest === custom)}
                onClick={() => void send({ type: 'claude.versions.install', version: 'latest' })}
              >
                {latest && latest === custom
                  ? t('settings:claudeVersions.upToDate')
                  : latest
                    ? t('settings:claudeVersions.installVersion', { version: latest })
                    : t('settings:claudeVersions.installLatest')}
              </button>
            </Row>
            <Row
              title={t('settings:claudeVersions.specific')}
              detail={t('settings:claudeVersions.specificDetail')}
            >
              <form
                className="setting-actions"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (versionPattern.test(wanted))
                    void send({ type: 'claude.versions.install', version: wanted }).then(
                      (done) => done && setTyped(''),
                    );
                }}
              >
                <input
                  aria-label={t('settings:claudeVersions.specific')}
                  value={typed}
                  placeholder={t('settings:claudeVersions.specificPlaceholder', {
                    version: latest ?? '2.1.0',
                  })}
                  maxLength={20}
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setTyped(event.target.value)}
                />
                <button className="button" disabled={busy || !versionPattern.test(wanted)}>
                  {t('settings:claudeVersions.install')}
                </button>
              </form>
            </Row>
            {option(
              'chat',
              t('settings:claudeVersions.chat'),
              t('settings:claudeVersions.chatDetail'),
            )}
            {option(
              'terminal',
              t('settings:claudeVersions.terminal'),
              t('settings:claudeVersions.terminalDetail'),
            )}
          </>
        )}
      </div>
    </>
  );
}

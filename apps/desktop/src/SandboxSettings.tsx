import { useEffect, useState } from 'react';
import { useT } from './i18n.ts';
import { SettingText } from './ui.tsx';

const MODES: SandboxMode[] = ['project', 'readonly', 'full'];

// What Claude's PowerShell and cmd commands on this computer may change (sandbox-run.mjs). The client keeps the choice
// in this computer's settings, where no sandboxed command reaches, and it is changed here alone: not from a phone, a
// browser or another computer. ccdt on this computer follows it too. It applies from the next command.
export default function SandboxSettings() {
  const t = useT();
  const [state, setState] = useState<{ mode: SandboxMode; available: boolean } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    void window.desktop?.sandbox().then(setState, () => setFailure(t('settings:sandbox.unknown')));
  }, [t]);
  async function save(mode: SandboxMode) {
    setFailure(null);
    const before = state;
    setState((current) => current && { ...current, mode });
    try {
      await window.desktop!.setSandbox(mode);
    } catch (error) {
      setState(before);
      setFailure(error instanceof Error ? error.message : t('settings:saveFailed'));
    }
  }
  const mode = state?.mode ?? 'project';
  // A page in a browser is no computer's.
  if (!window.desktop) return null;
  return (
    <>
      <h2 className="page-heading">{t('settings:sandbox.heading')}</h2>
      <p className="muted page-section-note">{t('settings:sandbox.intro')}</p>
      {failure && (
        <p className="error-text" role="alert">
          {failure}
        </p>
      )}
      <div className="settings-list card">
        <label>
          <SettingText
            title={t('settings:sandbox.title')}
            detail={t(`settings:sandbox.detail.${mode}`)}
            help="execution#sandbox"
          />
          <select
            aria-label={t('settings:sandbox.title')}
            disabled={!state?.available}
            value={mode}
            onChange={({ target }) => void save(target.value as SandboxMode)}
          >
            {MODES.map((value) => (
              <option key={value} value={value}>
                {t(`settings:sandbox.mode.${value}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {state && !state.available && (
        <p className="muted page-section-note" data-testid="sandbox-unavailable">
          {t('settings:sandbox.unavailable')}
        </p>
      )}
    </>
  );
}

import { useState } from 'react';
import { AppWindow, Terminal } from 'lucide-react';
import type { Session } from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';
import { terminalState } from './RunStatus.tsx';
import { Menu, Modal, type MenuPosition } from './ui.tsx';

export default function TerminalControl({
  run,
  chip,
  connected,
  busy,
  continueHere,
}: {
  run: NonNullable<Session['activeRun']>;
  chip: boolean;
  connected: boolean;
  busy: boolean;
  continueHere: () => void;
}) {
  const t = useT();
  const [popup, setPopup] = useState<MenuPosition | 'confirm' | null>(null);
  const menu = popup === 'confirm' ? null : popup;
  const close = () => setPopup(null);
  const disabled = !connected || busy;
  const title = run.holder
    ? t('session:composer.surfaceCliOn', { holder: run.holder })
    : t('session:composer.surfaceCli');
  const state = terminalState(t, run.activity);
  const label = run.holder ? t('session:terminal.held', { holder: run.holder, state }) : state;
  const dot = (
    <span
      className={`running-dot${run.activity === 'working' && connected ? ' breathing' : ''}`}
      aria-hidden="true"
    />
  );
  return (
    <>
      {chip ? (
        <button
          type="button"
          className="chip surface-chip cli"
          title={title}
          aria-description={label}
          aria-haspopup="menu"
          aria-expanded={!!menu}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            setPopup({ x: box.left, y: box.top - 6, above: true });
          }}
        >
          {run.activity === 'working' && dot}
          <Terminal />
          <span>CLI</span>
        </button>
      ) : (
        <div className="run-indicator terminal-held" role="status">
          {dot}
          <span className="terminal-held-state">{label}</span>
          <button
            type="button"
            className="button"
            disabled={disabled}
            onClick={() => setPopup('confirm')}
          >
            {t('session:terminal.continue')}
          </button>
        </div>
      )}
      {menu && (
        <Menu
          {...menu}
          label={title}
          heading={label}
          onClose={close}
          items={[
            {
              label: t('session:terminal.continue'),
              icon: <AppWindow />,
              disabled,
              run: () => setPopup('confirm'),
            },
          ]}
        />
      )}
      {popup === 'confirm' && (
        <Modal title={t('session:terminal.continueTitle')} onClose={close}>
          <p>
            {run.holder
              ? t('session:terminal.continueClose', { holder: run.holder })
              : t('session:terminal.continueCloseAnywhere')}
          </p>
          {run.activity !== 'idle' && <p>{t('session:terminal.continueCut')}</p>}
          <div className="dialog-actions">
            <button type="button" className="button secondary" onClick={close}>
              {t('common:cancel')}
            </button>
            <button
              type="button"
              className="button primary"
              disabled={disabled}
              onClick={() => {
                close();
                continueHere();
              }}
            >
              {t('session:terminal.continue')}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

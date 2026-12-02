import { useEffect, useState, useSyncExternalStore } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useT } from './i18n.ts';
import type { ProxyClient } from './client.ts';
import { IconButton, Modal, Row, SettingText, SettingsHeading, Switch } from './ui.tsx';

// A forward as this computer keeps it (electron/forward-rules.mjs): the address it reaches never leaves here.
export type Forward = { id: string; name: string; port: number; target: string };
type Kept = { enabled: boolean; forwards: Forward[] };

// The forwards of the service at `url`, and whether forwarding is on, as kept on this computer for the desktop
// client and ccdt alike: read again whenever either changes them.
function useForwards(url: string) {
  const [kept, setKept] = useState<Kept | null>(null);
  useEffect(() => {
    const forwards = window.desktop?.forwards;
    if (!forwards) return;
    let live = true;
    const load = () =>
      void forwards.load(url).then(
        (value) => live && setKept(value),
        () => {},
      );
    load();
    const stop = forwards.onChanged(load);
    return () => {
      live = false;
      stop();
    };
  }, [url]);
  return kept;
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// The user's forwards to this service: ports on its loopback that reach addresses this computer reaches, for
// Claude and the service's other programs. Off until the user turns it on; the execution channel, SSH, is always
// there. How each forward stands is the service's word, while this window's connection carries the commands.
export default function ForwardSettings({ client, url }: { client: ProxyClient; url: string }) {
  const t = useT();
  const kept = useForwards(url);
  const states = useSyncExternalStore(client.subscribe, () => client.getSnapshot().forwardStates);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const forwards = window.desktop?.forwards;
  if (!kept || !forwards) return null;
  async function run(task: () => Promise<unknown>) {
    setError('');
    try {
      await task();
    } catch (failure) {
      setError(message(failure));
    }
  }
  const stateOf = (forward: Forward) => {
    if (!kept.enabled) return t('settings:forwards.state.off');
    const state = states?.find((item) => item.id === forward.id && item.port === forward.port);
    return state ? t(`settings:forwards.state.${state.state}`) : '';
  };
  return (
    <>
      <p className="muted page-section-note">{t('settings:forwards.intro')}</p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="card">
        <Row title={t('settings:forwards.switch')} detail={t('settings:forwards.switchDetail')}>
          <Switch
            label={t('settings:forwards.switch')}
            checked={kept.enabled}
            onChange={(on) => void run(() => forwards.enable(on))}
          />
        </Row>
      </div>
      <SettingsHeading>{t('settings:forwards.list')}</SettingsHeading>
      <div className="card">
        <Row title="SSH" detail={t('settings:forwards.sshDetail')}>
          <span className="setting-value">{t('settings:forwards.state.always')}</span>
        </Row>
        {kept.forwards.map((forward) => (
          <Row
            key={forward.id}
            title={forward.name || forward.id}
            detail={t('settings:forwards.route', { port: forward.port, target: forward.target })}
          >
            <div className="setting-actions">
              <span className="setting-value">{stateOf(forward)}</span>
              <IconButton
                title={t('settings:forwards.remove', { name: forward.name || forward.id })}
                onClick={() => void run(() => forwards.remove(url, forward.id))}
              >
                <Trash2 />
              </IconButton>
            </div>
          </Row>
        ))}
        <div className="setting-row">
          <button type="button" className="button" onClick={() => setAdding(true)}>
            <Plus />
            {t('settings:forwards.add')}
          </button>
        </div>
      </div>
      {adding && <AddForward url={url} enabled={kept.enabled} close={() => setAdding(false)} />}
    </>
  );
}

// The fields of a new forward: a name for the user, the port on the service's loopback, and the address it reaches.
function ForwardFields({
  value,
  change,
}: {
  value: { name: string; port: string; target: string };
  change: (value: { name: string; port: string; target: string }) => void;
}) {
  const t = useT();
  return (
    <>
      <label>
        {t('settings:forwards.name')}
        <input
          value={value.name}
          maxLength={64}
          placeholder={t('settings:forwards.namePlaceholder')}
          onChange={(event) => change({ ...value, name: event.target.value })}
        />
      </label>
      <label>
        {t('settings:forwards.port')}
        <input
          inputMode="numeric"
          required
          pattern="[0-9]{4,5}"
          value={value.port}
          placeholder="8080"
          onChange={(event) => change({ ...value, port: event.target.value })}
        />
        <small className="muted">{t('settings:forwards.portDetail')}</small>
      </label>
      <label>
        {t('settings:forwards.target')}
        <input
          required
          value={value.target}
          placeholder="127.0.0.1:3000"
          onChange={(event) => change({ ...value, target: event.target.value })}
        />
        <small className="muted">{t('settings:forwards.targetDetail')}</small>
      </label>
    </>
  );
}

function AddForward({ url, enabled, close }: { url: string; enabled: boolean; close: () => void }) {
  const t = useT();
  const [value, setValue] = useState({ name: '', port: '', target: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    setBusy(true);
    setError('');
    try {
      await window.desktop!.forwards.save(url, {
        name: value.name.trim(),
        port: Number(value.port),
        target: value.target.trim(),
      });
      close();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={t('settings:forwards.add')} help="forwards" onClose={() => !busy && close()}>
      <form
        className="web-settings-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) void submit();
        }}
      >
        <fieldset disabled={busy}>
          <ForwardFields value={value} change={setValue} />
          {!enabled && <small className="muted">{t('settings:forwards.whenOn')}</small>}
        </fieldset>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={close}>
            {t('common:cancel')}
          </button>
          <button className="button primary" disabled={busy}>
            {t('settings:forwards.addConfirm')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// A forward Claude asks for on this computer, put to the user: nothing is kept unless they agree, and agreeing
// turns forwarding on. Closing the dialog declines, which is why it offers no help link: the help opens in its place.
export function ForwardRequestDialog({ client, url }: { client: ProxyClient; url: string }) {
  const t = useT();
  const request = useSyncExternalStore(client.subscribe, () => client.getSnapshot().forwardRequest);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = request?.requestId;
  useEffect(() => {
    setError('');
    if (requestId)
      void window.desktop?.forwards.load(url).then(
        (kept) => setEnabled(kept.enabled),
        () => {},
      );
  }, [requestId, url]);
  if (!request || !window.desktop) return null;
  const decline = () => !busy && client.answerForward(request.requestId, false);
  async function accept() {
    setBusy(true);
    setError('');
    try {
      const forwards = window.desktop!.forwards;
      await forwards.save(url, {
        name: request!.name,
        port: request!.port,
        target: request!.target,
      });
      if (!enabled) await forwards.enable(true);
      client.answerForward(request!.requestId, true);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={t('settings:forwards.request.title')} onClose={decline}>
      <div className="forward-request">
        {request.session && (
          <p className="muted">
            {t('settings:forwards.request.from', { title: request.session.title })}
          </p>
        )}
        <div className="card">
          <div className="setting-row">
            <SettingText
              title={request.name || String(request.port)}
              detail={t('settings:forwards.route', { port: request.port, target: request.target })}
            />
          </div>
        </div>
        <p className="muted">{t('settings:forwards.request.note')}</p>
        {!enabled && <p className="muted">{t('settings:forwards.request.turnsOn')}</p>}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={decline}>
            {t('settings:forwards.request.decline')}
          </button>
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void accept()}
          >
            {t('settings:forwards.request.accept')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

import { useState, useSyncExternalStore } from 'react';
import { Check, Pencil } from 'lucide-react';
import type { ProxyClient } from './client.ts';
import { knownDevices } from './device.ts';
import type { KnownDevice } from './device.ts';
import { useT } from './i18n.ts';
import { Modal, Row } from './ui.tsx';

// A computer as a window shows it: the name the service calls it by, and its own host name beside a name the user
// gave it.
type Named = { id: string; name: string; hostname?: string };

// Names one of the user's computers for every window, ccdt and Claude (see device-names.ts on the service); an empty
// name gives it back its own host name.
export function RenameDeviceDialog({
  client,
  device,
  close,
}: {
  client: ProxyClient;
  device: Named;
  close: () => void;
}) {
  const t = useT();
  const own = device.hostname ?? device.name;
  const [name, setName] = useState(device.hostname ? device.name : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setError(null);
    setBusy(true);
    try {
      await client.request({ type: 'device.rename', deviceId: device.id, name: name.trim() });
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('settings:saveFailed'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={t('settings:devices.renameTitle')}
      onClose={() => {
        if (!busy) close();
      }}
    >
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label>
          {t('settings:devices.name')}
          <input
            autoFocus
            maxLength={40}
            value={name}
            placeholder={own}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <p className="muted">{t('settings:devices.renameHint', { hostname: own })}</p>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={close}>
            {t('common:cancel')}
          </button>
          <button className="button primary" disabled={busy}>
            <Check />
            {t('common:save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// The line under a computer's name: its own host name where the user named it otherwise, whether it is online, and
// the host name Claude reaches it by.
export function deviceDetail(t: ReturnType<typeof useT>, device: KnownDevice) {
  return [
    device.hostname && t('settings:devices.hostname', { name: device.hostname }),
    device.online ? t('nav:online') : t('nav:offline'),
    device.host && t('settings:devices.host', { host: device.host }),
  ]
    .filter(Boolean)
    .join(' · ');
}

// The user's computers, this one first, each to be named: the service's own is named by its identity instead.
export default function DeviceSettings({
  client,
  browser,
}: {
  client: ProxyClient;
  browser: boolean;
}) {
  const t = useT();
  const { device, devices, sessions, projects, serverDeviceId } = useSyncExternalStore(
    client.subscribe,
    client.getSnapshot,
  );
  const [renaming, setRenaming] = useState<KnownDevice | null>(null);
  const list = knownDevices(t, {
    here: device,
    devices,
    sessions,
    projects,
    serverDeviceId,
    browser,
  }).filter((entry) => entry.id !== serverDeviceId);
  return (
    <>
      <p className="muted page-section-note">{t('settings:devices.intro')}</p>
      {list.length === 0 && <p className="muted">{t('settings:notify.devices.none')}</p>}
      <div className="card" hidden={list.length === 0}>
        {list.map((entry) => (
          <Row
            key={entry.id}
            title={
              entry.here ? t('settings:devices.thisComputer', { name: entry.name }) : entry.name
            }
            detail={deviceDetail(t, entry)}
          >
            <button
              type="button"
              className="button secondary"
              aria-label={t('settings:devices.renameOf', { name: entry.name })}
              onClick={() => setRenaming(entry)}
            >
              <Pencil />
              {t('settings:devices.rename')}
            </button>
          </Row>
        ))}
      </div>
      {renaming && (
        <RenameDeviceDialog client={client} device={renaming} close={() => setRenaming(null)} />
      )}
    </>
  );
}

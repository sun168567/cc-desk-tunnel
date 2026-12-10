import { useEffect, useState, useSyncExternalStore } from 'react';
import { IDENTITY_COLORS, serviceIdentitySchema } from '@cc-desk-tunnel/protocol';
import type { IdentityColor } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';
import { useT } from './i18n.ts';
import { IdentityMark } from './identity.tsx';
import { Row } from './ui.tsx';

// The service's name, colour and mark, which tell it from the user's others in every window, browser and terminal of
// ccdt. Kept by the service; saved with the button, or taken away.
export default function IdentitySettings({ client }: { client: ProxyClient }) {
  const t = useT();
  const identity = useSyncExternalStore(client.subscribe, () => client.getSnapshot().identity);
  const [name, setName] = useState(identity?.name ?? '');
  const [color, setColor] = useState<IdentityColor>(identity?.color ?? 'violet');
  const [mark, setMark] = useState(identity?.mark ?? '');
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Another window's change shows here as it comes.
  useEffect(() => {
    setName(identity?.name ?? '');
    setColor(identity?.color ?? 'violet');
    setMark(identity?.mark ?? '');
  }, [identity]);
  const draft = serviceIdentitySchema.safeParse({
    name,
    color,
    ...(mark.trim() ? { mark: mark.trim() } : {}),
  });
  const changed =
    name.trim() !== (identity?.name ?? '') ||
    color !== (identity?.color ?? 'violet') ||
    mark.trim() !== (identity?.mark ?? '');
  async function save(next: typeof identity) {
    setFailure(null);
    setSaving(true);
    try {
      await client.fetch({ type: 'identity.update', identity: next });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t('settings:saveFailed'));
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <p className="muted page-section-note">{t('settings:identity.intro')}</p>
      {failure && (
        <p className="error-text" role="alert">
          {failure}
        </p>
      )}
      <div className="settings-list card identity-settings">
        <Row title={t('settings:identity.name')}>
          <input
            aria-label={t('settings:identity.name')}
            value={name}
            maxLength={40}
            placeholder={t('settings:identity.namePlaceholder')}
            disabled={saving}
            onChange={(event) => setName(event.target.value)}
          />
        </Row>
        <Row title={t('settings:identity.color')}>
          <div
            className="identity-colors"
            role="radiogroup"
            aria-label={t('settings:identity.color')}
          >
            {IDENTITY_COLORS.map((key) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={color === key}
                aria-label={t(`settings:identity.colors.${key}`)}
                title={t(`settings:identity.colors.${key}`)}
                className={`identity-${key}`}
                disabled={saving}
                onClick={() => setColor(key)}
              />
            ))}
          </div>
        </Row>
        <Row title={t('settings:identity.mark')} detail={t('settings:identity.markDetail')}>
          <input
            className="identity-mark-input"
            aria-label={t('settings:identity.mark')}
            value={mark}
            placeholder={name.trim() ? Array.from(name.trim())[0] : ''}
            disabled={saving}
            onChange={(event) => setMark(event.target.value)}
          />
        </Row>
        <div className="identity-preview">
          <IdentityMark identity={draft.success ? draft.data : { name: name || '?', color }} />
          <strong>{name.trim() || t('settings:identity.namePlaceholder')}</strong>
          <span className="muted">{t('settings:identity.previewWhere')}</span>
        </div>
      </div>
      <div className="settings-actions">
        {identity && (
          <button
            type="button"
            className="button secondary"
            disabled={saving}
            onClick={() => void save(null)}
          >
            {t('settings:identity.clear')}
          </button>
        )}
        <button
          type="button"
          className="button primary"
          disabled={saving || !changed || !draft.success}
          onClick={() => draft.success && void save(draft.data)}
        >
          {t('settings:identity.save')}
        </button>
      </div>
    </>
  );
}

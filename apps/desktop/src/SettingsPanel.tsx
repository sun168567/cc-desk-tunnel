import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { modelName, modelDetail } from './modelNames.ts';
import type { NativeCapabilities, NativeSettings } from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';
import { cliSettingGroups } from './setting-fields.ts';
import type { CliField, CliKey, CliValue } from './setting-fields.ts';
import type { ProxyClient } from './client.ts';
import { Page, SettingText } from './ui.tsx';
import ClaudeVersionSettings from './ClaudeVersionSettings.tsx';

// Edits the official CLI's user settings on the cloud host. Each change is saved at once; "默认" removes the
// key so the CLI's own default applies.
export default function SettingsPanel({
  client,
  capabilities,
}: {
  client: ProxyClient;
  capabilities?: NativeCapabilities | null;
}) {
  const t = useT();
  const values = useSyncExternalStore(client.subscribe, () => client.state.settings);
  const fallback = useSyncExternalStore(client.subscribe, () => client.state.capabilities);
  const menuId = useId();
  const modelBox = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const focusOnOpen = useRef(0);
  function closeMenu() {
    if (menu.current?.contains(document.activeElement)) trigger.current?.focus();
    setOpen(false);
  }
  function moveFocus(step: number) {
    const options = menu.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (!options?.length) return;
    const index = [...options].indexOf(document.activeElement as HTMLButtonElement);
    const start = index < 0 && step < 0 ? 0 : index;
    options[(start + step + options.length) % options.length]?.focus();
  }
  useLayoutEffect(() => {
    const card = menu.current;
    if (!card || !modelBox.current) return;
    const box = modelBox.current.getBoundingClientRect();
    const top = card.closest('.page')?.getBoundingClientRect().top ?? 0;
    const below = innerHeight - box.bottom;
    card.classList.toggle('above', card.offsetHeight + 13 > below && box.top - top > below);
    card.style.transform = '';
    const { left, right } = card.getBoundingClientRect();
    const edge = document.documentElement.clientWidth - 8;
    const shift = right > edge ? edge - right : left < 8 ? 8 - left : 0;
    if (shift) card.style.transform = `translateX(${shift}px)`;
    if (focusOnOpen.current) moveFocus(focusOnOpen.current);
    focusOnOpen.current = 0;
  }, [open, capabilities, fallback]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!modelBox.current?.contains(event.target as Node)) closeMenu();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  const models = new Map(
    (capabilities === undefined ? fallback : capabilities)?.models
      .filter((row) => row.source === 'native' && row.value !== 'default')
      .map((row) => [row.value, row]),
  );
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Text being typed, by key; it is saved when the box is left.
  const [typed, setTyped] = useState<Partial<Record<CliKey, string>>>({});
  useEffect(() => {
    let current = true;
    client.fetch({ type: 'settings.get' }).catch((error: Error) => {
      if (current) setFailure(error.message);
    });
    return () => {
      current = false;
    };
  }, [client]);
  async function save(change: Partial<NativeSettings>) {
    setFailure(null);
    setSaving(true);
    try {
      await client.fetch({ type: 'settings.update', values: change });
      setTyped({});
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t('settings:saveFailed'));
    } finally {
      setSaving(false);
    }
  }
  function control(field: CliField, value: CliValue) {
    if (field.kind === 'text') {
      const saved = field.write(value);
      const text = typed[field.key] ?? saved;
      const commit = () => {
        if (saving || (field.key === 'model' && typed.model === undefined)) return;
        if (field.write(field.read(text.trim())) !== saved)
          void save({ [field.key]: field.read(text.trim()) });
        else setTyped(({ [field.key]: _left, ...rest }) => rest);
      };
      const input = (
        <input
          aria-label={field.title}
          disabled={saving}
          value={text}
          placeholder={field.placeholder}
          maxLength={200}
          spellCheck={false}
          onChange={(event) => setTyped({ ...typed, [field.key]: event.target.value })}
          onPointerDown={field.key === 'model' ? () => setOpen(false) : undefined}
          onBlur={field.key === 'model' ? undefined : commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
      );
      if (field.key !== 'model') return input;
      const choose = t('session:model.choose');
      return (
        <div
          className="cli-model"
          ref={modelBox}
          onBlur={(event) => {
            if (modelBox.current?.contains(event.relatedTarget)) return;
            setOpen(false);
            commit();
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            if (open) moveFocus(step);
            else {
              focusOnOpen.current = step;
              setOpen(true);
            }
          }}
        >
          {input}
          <button
            type="button"
            aria-label={choose}
            aria-haspopup="listbox"
            ref={trigger}
            aria-expanded={open}
            aria-controls={menuId}
            onClick={(event) => {
              if (open) return closeMenu();
              if (event.detail === 0) focusOnOpen.current = 1;
              setOpen(true);
            }}
            disabled={saving}
            onPointerDown={(event) => event.preventDefault()}
          >
            <ChevronDown size={16} />
          </button>
          {open && (
            <div
              ref={menu}
              id={menuId}
              className="cli-model-menu"
              role="listbox"
              aria-label={choose}
              onPointerDown={(event) => event.preventDefault()}
            >
              {[null, ...models.values()].map((row) => {
                const name = row ? modelName(row) : t('session:model.default');
                const selected = row ? saved === row.value || saved === row.resolvedModel : !saved;
                return (
                  <button
                    type="button"
                    role="option"
                    key={row?.value ?? 'default'}
                    aria-selected={selected}
                    disabled={saving}
                    title={row ? row.resolvedModel || modelDetail(row) : undefined}
                    onClick={() => {
                      closeMenu();
                      setTyped(({ model: _, ...rest }) => rest);
                      const next = row?.value ?? null;
                      if (next !== value) void save({ model: next });
                    }}
                  >
                    {name}
                    {row && row.value !== name && <small>{row.value}</small>}
                    {selected && <Check size={16} />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      );
    }
    const options: [string, string][] =
      field.kind === 'toggle'
        ? [
            ['true', t('settings:on')],
            ['false', t('settings:off')],
          ]
        : field.options;
    return (
      <select
        aria-label={field.title}
        disabled={saving}
        value={value === null ? '' : String(value)}
        onChange={({ target }) =>
          void save({
            [field.key]: !target.value
              ? null
              : field.kind === 'toggle'
                ? target.value === 'true'
                : field.read(target.value),
          })
        }
      >
        <option value="">{field.unset}</option>
        {options.map(([option, name]) => (
          <option key={option} value={option}>
            {name}
          </option>
        ))}
      </select>
    );
  }
  return (
    <Page title={t('settings:section.claude.name')} intro={t('settings:cli.intro')}>
      <ClaudeVersionSettings client={client} />
      {failure && (
        <p className="error-text" role="alert">
          {failure}
        </p>
      )}
      {values &&
        cliSettingGroups(t, values).map((group) => (
          <div key={group.name}>
            <h2 className="page-heading">{group.name}</h2>
            <div className="settings-list card">
              {group.fields.map((field) => {
                const Row = field.key === 'model' ? 'div' : 'label';
                return (
                  <Row
                    key={field.key}
                    className={field.key === 'model' ? 'setting-row' : undefined}
                  >
                    <SettingText title={field.title} detail={field.detail} help={field.help} />
                    {control(field, values[field.key])}
                  </Row>
                );
              })}
            </div>
          </div>
        ))}
    </Page>
  );
}

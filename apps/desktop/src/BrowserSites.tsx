import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Bot,
  Eraser,
  Import,
  KeyRound,
  Search,
  ShieldBan,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
} from 'lucide-react';
import Favicon from './BrowserFavicon.tsx';
import BrowserImport from './BrowserImport.tsx';
import { browserCall } from './browser.ts';
import type { BrowserAccess, BrowserSite, BrowserSites, BrowserState } from './browser.ts';
import { useT } from './i18n.ts';
import { ago } from './paths.ts';
import { IconButton, Modal, Switch } from './ui.tsx';

const accessIcons = {
  allow: <ShieldCheck />,
  ask: <ShieldQuestion />,
  block: <ShieldBan />,
} as const;

// Which of this computer's sites Claude may use, and what each has kept here: one place to see it all and to
// take any of it back.
export default function BrowserSitesDialog({
  state,
  start,
  onClose,
}: {
  state: BrowserState;
  // Opened for bringing sign-ins over.
  start?: 'import';
  onClose: () => void;
}) {
  const t = useT();
  const [list, setList] = useState<BrowserSites | null>(null);
  const [filter, setFilter] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [importing, setImporting] = useState(start === 'import');
  const load = useCallback(() => browserCall<BrowserSites>('sites').then(setList, () => {}), []);
  useEffect(() => {
    void load();
  }, [load, state.agent.prompts.length]);
  const act = (method: string, ...args: unknown[]) => void browserCall(method, ...args).then(load);
  const words = filter.trim().toLowerCase();
  const shown = (list?.sites ?? []).filter((site) => !words || site.host.includes(words));

  if (importing)
    return (
      <Modal title={t('browser:import.title')} onClose={onClose} help="built-in-browser#import">
        <div className="browser-dialog browser-sites">
          <BrowserImport
            onDone={() => {
              setImporting(false);
              void load();
            }}
          />
          <button type="button" className="browser-import-back" onClick={() => setImporting(false)}>
            <ArrowLeft />
            {t('browser:menu.sites')}
          </button>
        </div>
      </Modal>
    );

  return (
    <Modal title={t('browser:menu.sites')} onClose={onClose} help="built-in-browser#sites">
      <div className="browser-dialog browser-sites">
        <div className="browser-sites-top">
          <label className="browser-master">
            <Bot />
            <span>{t('browser:sites.agent')}</span>
            <Switch
              label={t('browser:sites.agent')}
              checked={state.enabled}
              onChange={(agent) => void browserCall('settings', { agent })}
            />
          </label>
          <div className="browser-default">
            <span>{t('browser:sites.default')}</span>
            <AccessChoice
              values={['ask', 'allow']}
              value={list?.default ?? 'ask'}
              disabled={!state.enabled}
              onChange={(value) => act('setDefault', value)}
            />
          </div>
        </div>
        <label className="browser-filter">
          <Search />
          <input
            aria-label={t('browser:sites.filter')}
            placeholder={t('browser:sites.filter')}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
        <ul className={`browser-site-list ${state.enabled ? '' : 'off'}`}>
          {shown.map((site) => (
            <SiteRow key={site.site} site={site} act={act} />
          ))}
          {list && !shown.length && <li className="muted empty">{t('browser:sites.empty')}</li>}
        </ul>
        <div className="browser-sites-foot">
          <span className="muted">{t('browser:sites.local')}</span>
          <span className="grow" />
          {!confirming && (
            <button type="button" className="button compact" onClick={() => setImporting(true)}>
              <Import />
              {t('browser:import.title')}
            </button>
          )}
          {confirming ? (
            <>
              <button type="button" className="button compact" onClick={() => setConfirming(false)}>
                {t('common:cancel')}
              </button>
              <button
                type="button"
                className="button compact danger"
                onClick={() => {
                  setConfirming(false);
                  act('clearAll');
                }}
              >
                <Trash2 />
                {t('browser:sites.clearAllConfirm')}
              </button>
            </>
          ) : (
            <button type="button" className="button compact" onClick={() => setConfirming(true)}>
              <Trash2 />
              {t('browser:sites.clearAll')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function SiteRow({
  site,
  act,
}: {
  site: BrowserSite;
  act: (method: string, ...args: unknown[]) => void;
}) {
  const t = useT();
  return (
    <li>
      <Favicon tab={{ url: site.site }} />
      <span className="browser-site-host" title={site.site}>
        {site.host}
      </span>
      {site.session && (
        <span
          className="browser-site-badge"
          title={t('browser:site.signedIn', { count: site.cookies })}
        >
          <KeyRound />
        </span>
      )}
      {site.imported && (
        <span
          className="browser-site-badge"
          title={t('browser:sites.imported', { from: site.imported.from })}
        >
          <Import />
        </span>
      )}
      <span className="grow" />
      {site.usedAt && (
        <small className="browser-site-used" title={t('browser:sites.usedAt')}>
          <Bot />
          {ago(t, site.usedAt)}
        </small>
      )}
      <AccessChoice
        values={['allow', 'ask', 'block']}
        value={site.effective}
        onChange={(value) => act('setSite', site.site, value)}
      />
      <IconButton
        title={
          site.cookies
            ? `${t('browser:site.clear')} · ${t('browser:site.cookies', { count: site.cookies })}`
            : t('browser:site.clear')
        }
        onClick={() => act('forgetSite', site.site)}
      >
        <Eraser />
      </IconButton>
    </li>
  );
}

// One of a few choices, each an icon named by its tip.
function AccessChoice<V extends BrowserAccess>({
  values,
  value,
  disabled = false,
  onChange,
}: {
  values: readonly V[];
  value: BrowserAccess;
  disabled?: boolean;
  onChange: (value: V) => void;
}) {
  const t = useT();
  return (
    <span className="browser-access" role="radiogroup" aria-label={t('browser:access.title')}>
      {values.map((item: BrowserAccess & V) => (
        <button
          type="button"
          role="radio"
          key={item}
          aria-checked={item === value}
          className={`access-${item}`}
          title={t(`browser:access.${item as BrowserAccess}`)}
          aria-label={t(`browser:access.${item as BrowserAccess}`)}
          disabled={disabled}
          onClick={() => onChange(item)}
        >
          {accessIcons[item]}
        </button>
      ))}
    </span>
  );
}

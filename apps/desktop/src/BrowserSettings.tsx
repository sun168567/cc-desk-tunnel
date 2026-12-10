import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ShieldAlert } from 'lucide-react';
import { HistoryDialog } from './BrowserPanel.tsx';
import BrowserSitesDialog from './BrowserSites.tsx';
import { browserCall, useBrowserState } from './browser.ts';
import type { BrowserAccess, BrowserSettings as Settings, BrowserSites } from './browser.ts';
import { useT } from './i18n.ts';
import { Page, Row, SettingText, Switch } from './ui.tsx';

const engines = ['bing', 'google', 'duckduckgo', 'baidu'] as const;
const places = ['system', 'inside'] as const;
const accesses = ['ask', 'allow', 'block'] as const;

// One of a few named choices.
function Choice<V extends string>({
  title,
  detail,
  values,
  value,
  name,
  disabled = false,
  onChange,
}: {
  title: string;
  detail?: ReactNode;
  values: readonly V[];
  value: V;
  name: (value: V) => string;
  disabled?: boolean;
  onChange: (value: V) => void;
}) {
  return (
    <div className="setting-row stat-picks">
      <SettingText title={title} detail={detail} />
      <div className="stat-chips" role="radiogroup" aria-label={title}>
        {values.map((item) => (
          <button
            type="button"
            key={item}
            role="radio"
            className="stat-chip"
            aria-checked={item === value}
            disabled={disabled}
            onClick={() => onChange(item)}
          >
            {name(item)}
          </button>
        ))}
      </div>
    </div>
  );
}

// The built-in browser's settings: how it behaves for the user, what it keeps, and what Claude may do in it. They
// are this computer's, and of this connection (see electron/browser-host.mjs).
export default function BrowserSettings() {
  const t = useT();
  const state = useBrowserState();
  const [sites, setSites] = useState<BrowserSites | null>(null);
  const [folder, setFolder] = useState('');
  const [dialog, setDialog] = useState<'sites' | 'import' | 'history' | null>(null);
  const [clearing, setClearing] = useState(false);
  const load = useCallback(() => {
    void browserCall<BrowserSites>('sites').then(setSites, () => {});
    void browserCall<string>('downloadDir').then(setFolder, () => {});
  }, []);
  useEffect(load, [load, dialog]);
  if (!state)
    return <Page title={t('settings:section.browser.name')} intro={t('browser:settings.scope')} />;

  const { settings } = state;
  const set = (values: Partial<Settings>) => void browserCall('settings', values);
  const off = !state.enabled;
  const access = (item: BrowserAccess) => t(`browser:access.short.${item}`);
  return (
    <Page title={t('settings:section.browser.name')} intro={t('browser:settings.scope')}>
      <div className="card">
        <Row title={t('browser:sites.agent')} detail={t('browser:settings.agentDetail')}>
          <Switch
            label={t('browser:sites.agent')}
            checked={state.enabled}
            onChange={(agent) => set({ agent })}
          />
        </Row>
      </div>

      <h2 className="page-heading">{t('browser:settings.heading.general')}</h2>
      <div className="card">
        <Choice
          title={t('browser:settings.search')}
          values={engines}
          value={
            (engines as readonly string[]).includes(settings.searchEngine)
              ? (settings.searchEngine as (typeof engines)[number])
              : 'bing'
          }
          name={(item) => t(`browser:settings.engine.${item}`)}
          onChange={(searchEngine) => set({ searchEngine })}
        />
        <Choice
          title={t('browser:settings.links')}
          values={places}
          value={settings.links}
          name={(item) => t(`browser:settings.place.${item}`)}
          onChange={(links) => set({ links })}
        />
        <Choice
          title={t('browser:settings.localLinks')}
          detail={t('browser:settings.localLinksDetail')}
          values={places}
          value={settings.localLinks}
          name={(item) => t(`browser:settings.place.${item}`)}
          onChange={(localLinks) => set({ localLinks })}
        />
        <Row
          title={t('browser:settings.pickPicture')}
          detail={t('browser:settings.pickPictureDetail')}
          help="built-in-browser#together"
        >
          <Switch
            label={t('browser:settings.pickPicture')}
            checked={settings.pickPicture}
            onChange={(pickPicture) => set({ pickPicture })}
          />
        </Row>
      </div>

      <h2 className="page-heading">{t('browser:settings.heading.data')}</h2>
      <div className="card">
        <Row
          title={t('browser:import.title')}
          detail={t('browser:settings.importDetail')}
          help="built-in-browser#import"
        >
          <button type="button" className="button" onClick={() => setDialog('import')}>
            {t('browser:settings.import')}
          </button>
        </Row>
        <Row
          title={t('browser:menu.sites')}
          detail={t('browser:settings.sitesDetail', { count: sites?.sites.length ?? 0 })}
          help="built-in-browser#sites"
        >
          <button type="button" className="button" onClick={() => setDialog('sites')}>
            {t('browser:settings.manage')}
          </button>
        </Row>
        <Row title={t('browser:menu.history')}>
          <button type="button" className="button" onClick={() => setDialog('history')}>
            {t('browser:settings.manage')}
          </button>
        </Row>
        <Row title={t('browser:settings.clear')} detail={t('browser:settings.clearDetail')}>
          {clearing ? (
            <span className="setting-actions">
              <button type="button" className="button" onClick={() => setClearing(false)}>
                {t('common:cancel')}
              </button>
              <button
                type="button"
                className="button danger"
                onClick={() => {
                  setClearing(false);
                  void browserCall('clearBrowsing').then(load);
                }}
              >
                {t('browser:settings.clearConfirm')}
              </button>
            </span>
          ) : (
            <button type="button" className="button" onClick={() => setClearing(true)}>
              {t('browser:settings.clear')}
            </button>
          )}
        </Row>
      </div>

      <h2 className="page-heading">{t('browser:settings.heading.downloads')}</h2>
      <div className="card">
        <Row
          title={t('browser:settings.downloadDir')}
          detail={<code className="setting-path">{folder}</code>}
        >
          <span className="setting-actions">
            <button
              type="button"
              className="button"
              onClick={() => void browserCall<string>('chooseDownloadDir').then(setFolder)}
            >
              {t('browser:settings.change')}
            </button>
            {settings.downloadDir && (
              <button
                type="button"
                className="button"
                onClick={() => void browserCall('settings', { downloadDir: '' }).then(load)}
              >
                {t('settings:reset')}
              </button>
            )}
          </span>
        </Row>
        <Row title={t('browser:settings.downloadAsk')}>
          <Switch
            label={t('browser:settings.downloadAsk')}
            checked={settings.downloadAsk}
            onChange={(downloadAsk) => set({ downloadAsk })}
          />
        </Row>
      </div>

      <h2 className="page-heading">{t('browser:settings.heading.claude')}</h2>
      <div className="card">
        <Choice
          title={t('browser:settings.newSites')}
          detail={t('browser:settings.newSitesDetail')}
          values={['ask', 'allow'] as const}
          value={sites?.default ?? 'ask'}
          name={access}
          disabled={off}
          onChange={(value) => void browserCall('setDefault', value).then(load)}
        />
        <Row title={t('browser:settings.local')} detail={t('browser:settings.localDetail')}>
          <Switch
            label={t('browser:settings.local')}
            checked={sites?.local ?? true}
            disabled={off}
            onChange={(allowed) => void browserCall('setLocal', allowed).then(load)}
          />
        </Row>
        <Choice
          title={t('browser:settings.agentDownloads')}
          values={accesses}
          value={settings.agentDownloads}
          name={access}
          disabled={off}
          onChange={(agentDownloads) => set({ agentDownloads })}
        />
        <Choice
          title={t('browser:settings.agentUploads')}
          detail={t('browser:settings.agentUploadsDetail')}
          values={accesses}
          value={settings.agentUploads}
          name={access}
          disabled={off}
          onChange={(agentUploads) => set({ agentUploads })}
        />
        <Row title={t('browser:settings.pagePermissions')}>
          <span className="muted">{t('browser:settings.pagePermissionsValue')}</span>
        </Row>
      </div>

      <h2 className="page-heading">{t('browser:settings.heading.advanced')}</h2>
      <div className="card">
        <Row
          title={t('browser:settings.fullProtocol')}
          detail={
            <>
              <span className="browser-risk">
                <ShieldAlert />
                {t('browser:settings.risk')}
              </span>
              {t('browser:settings.fullProtocolDetail')}
            </>
          }
          help="built-in-browser#protocol"
        >
          <Switch
            label={t('browser:settings.fullProtocol')}
            checked={settings.fullProtocol}
            disabled={off}
            onChange={(fullProtocol) => set({ fullProtocol })}
          />
        </Row>
      </div>

      {(dialog === 'sites' || dialog === 'import') && (
        <BrowserSitesDialog
          state={state}
          start={dialog === 'import' ? 'import' : undefined}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'history' && (
        <HistoryDialog
          open={(url) => void browserCall('show', url)}
          onClose={() => setDialog(null)}
        />
      )}
    </Page>
  );
}

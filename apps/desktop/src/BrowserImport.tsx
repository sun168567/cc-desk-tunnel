import { useEffect, useState } from 'react';
import { Check, Copy, KeyRound, Search } from 'lucide-react';
import Favicon from './BrowserFavicon.tsx';
import { browserCall } from './browser.ts';
import { copyText } from './copy.tsx';
import { useT } from './i18n.ts';

type Source = { id: string; name: string; on: boolean };
type Found = { site: string; count: number; session: boolean };
type Failure = 'off' | 'refused' | 'timeout';

// Sign-ins brought over from the user's own browser, the sites of their choosing: that browser hands its cookies
// over itself, once its user has turned its debugging connection on and allowed this connection (see
// electron/browser-import.mjs).
export default function BrowserImport({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [sources, setSources] = useState<Source[] | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [found, setFound] = useState<Found[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  useEffect(() => {
    // A list that could not be had is said as none found: there is nothing to bring sign-ins over from.
    void browserCall<Source[]>('importSources').then(
      (list) => {
        setSources(list);
        setSource(list[0] ?? null);
      },
      () => setSources([]),
    );
    return () => void browserCall('importCancel');
  }, []);

  const connect = async () => {
    if (!source) return;
    setWaiting(true);
    setFailure(null);
    try {
      const answer = await browserCall<{ sites?: Found[]; error?: Failure | 'cancelled' }>(
        'importRead',
        source.id,
      );
      if (answer.sites) setFound(answer.sites);
      else if (answer.error !== 'cancelled') setFailure(answer.error ?? 'refused');
    } catch {
      // Not read, for whatever reason: said as the browser not letting it be read, as the main process does.
      setFailure('refused');
    } finally {
      setWaiting(false);
    }
  };
  const toggle = (site: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(site)) next.add(site);
      return next;
    });

  if (sources && !sources.length) return <p className="muted">{t('browser:import.none')}</p>;
  if (!source) return null;

  if (found) {
    const words = filter.trim().toLowerCase();
    const shown = found.filter((item) => !words || item.site.includes(words));
    return (
      <div className="browser-import">
        <label className="browser-filter">
          <Search />
          <input
            autoFocus
            aria-label={t('browser:sites.filter')}
            placeholder={t('browser:sites.filter')}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
        <ul className="browser-site-list browser-import-list">
          {shown.map((item) => (
            <li key={item.site}>
              <label>
                <input
                  type="checkbox"
                  checked={chosen.has(item.site)}
                  onChange={() => toggle(item.site)}
                />
                <Favicon tab={{ url: `https://${item.site}` }} />
                <span className="browser-site-host">{item.site}</span>
                {item.session && (
                  <span className="browser-site-badge" title={t('browser:site.signedIn')}>
                    <KeyRound />
                  </span>
                )}
                <span className="grow" />
                <small className="browser-site-used">
                  {t('browser:site.cookies', { count: item.count })}
                </small>
              </label>
            </li>
          ))}
          {!shown.length && <li className="muted empty">{t('browser:sites.empty')}</li>}
        </ul>
        <div className="browser-sites-foot">
          <span className="muted">{t('browser:import.hint')}</span>
          <span className="grow" />
          <button
            type="button"
            className="button compact primary"
            disabled={!chosen.size}
            onClick={() => void browserCall('importApply', [...chosen]).then(onDone)}
          >
            <Check />
            {t('browser:import.apply', { count: chosen.size })}
          </button>
        </div>
      </div>
    );
  }

  const address = 'chrome://inspect/#remote-debugging';
  return (
    <div className="browser-import">
      {sources && sources.length > 1 && (
        <div className="segmented" role="group" aria-label={t('browser:import.from')}>
          {sources.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-pressed={item.id === source.id}
              disabled={waiting}
              onClick={() => {
                setSource(item);
                setFailure(null);
              }}
            >
              {item.name}
            </button>
          ))}
        </div>
      )}
      <ol className="browser-import-steps">
        <li>
          <span>{t('browser:import.step.open', { name: source.name })}</span>
          <code>{address}</code>
          <button
            type="button"
            className="icon-button"
            title={t('common:copy.copy')}
            aria-label={t('common:copy.copy')}
            onClick={() => void copyText(address)}
          >
            <Copy />
          </button>
        </li>
        <li>{t('browser:import.step.allow')}</li>
        <li>{t('browser:import.step.connect', { name: source.name })}</li>
      </ol>
      {failure && (
        <p className="error-text">{t(`browser:import.failed.${failure}`, { name: source.name })}</p>
      )}
      <div className="browser-sites-foot">
        <span className="muted">{t('browser:import.hint')}</span>
        <span className="grow" />
        {waiting ? (
          <>
            <span className="browser-spinner" aria-hidden="true" />
            <span className="muted">{t('browser:import.waiting', { name: source.name })}</span>
            <button
              type="button"
              className="button compact"
              onClick={() => void browserCall('importCancel')}
            >
              {t('common:cancel')}
            </button>
          </>
        ) : (
          <button type="button" className="button compact primary" onClick={() => void connect()}>
            {t('browser:import.connect')}
          </button>
        )}
      </div>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { File, Folder, Globe, Search, SquareTerminal } from 'lucide-react';
import { browserCall } from './browser.ts';
import { localeOf, useT } from './i18n.ts';
import { recentFiles } from './recentFiles.ts';
import type { SideView } from './SideTabs.tsx';

// A path of this computer, typed: to the files, where anything else goes to the browser as an address or a search.
const pathLike = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/;

// The page a new tab of the side panel starts on, as Codex's: a box for an address or a path, the panel's parts to
// open, and the files and pages been to lately.
export default function NewTabPage({
  show,
  web,
  filesDetail,
  bgCount,
  openWeb,
  openPath,
  openFile,
  placeLabel,
}: {
  show: (view: SideView) => void;
  // Whether the built-in browser is there.
  web: boolean;
  // Where the files are: the project, or the computer.
  filesDetail: string;
  bgCount: number;
  // An address, a search, or '' for an empty page.
  openWeb: (input: string) => void;
  // A path of this computer, as typed.
  openPath: (path: string) => void;
  // A file the panel had open, as the panel names it.
  openFile: (place: string, path: string) => void;
  placeLabel: (place: string) => string | undefined;
}) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const [pages, setPages] = useState<{ url: string; title: string; at: number }[]>([]);
  useEffect(() => {
    if (web)
      void browserCall<{ url: string; title: string; at: number }[]>('history').then(
        setPages,
        () => {},
      );
  }, [web]);
  const ago = new Intl.RelativeTimeFormat(localeOf(t), { numeric: 'auto' });
  const since = (at: number) => {
    const minutes = Math.round((at - Date.now()) / 60_000);
    if (minutes > -60) return ago.format(minutes, 'minute');
    if (minutes > -24 * 60) return ago.format(Math.round(minutes / 60), 'hour');
    return ago.format(Math.round(minutes / (24 * 60)), 'day');
  };
  const recent = [
    ...recentFiles()
      .filter((item) => placeLabel(item.place) !== undefined)
      .map((item) => ({
        key: `file:${item.place}:${item.path}`,
        icon: <File />,
        // The file in its folder; the whole path where it is pointed at.
        name: item.path.split(/[\\/]/).filter(Boolean).slice(-2).join('/'),
        path: item.path,
        kind: t('files:side.file'),
        at: item.at,
        open: () => openFile(item.place, item.path),
      })),
    ...pages.map((item) => ({
      key: `page:${item.url}`,
      icon: <Globe />,
      name: item.title || item.url,
      path: item.url,
      kind: t('files:side.page'),
      at: item.at,
      open: () => openWeb(item.url),
    })),
  ]
    .sort((left, right) => right.at - left.at)
    .slice(0, 6);
  return (
    <section className="new-tab" aria-label={t('files:side.newTab')}>
      <form
        className="new-tab-search"
        onSubmit={(event) => {
          event.preventDefault();
          const input = typed.trim();
          if (!input) return;
          if (pathLike.test(input)) openPath(input);
          else if (web) openWeb(input);
        }}
      >
        <Search aria-hidden="true" />
        <input
          // The page is opened to be typed in.
          autoFocus
          aria-label={t('files:side.address')}
          placeholder={t('files:side.address')}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
      </form>
      <h3>{t('files:side.open')}</h3>
      <div className="new-tab-cards">
        <button type="button" onClick={() => show('files')}>
          <Folder />
          <span>{t('session:files.title')}</span>
          <small>{filesDetail}</small>
        </button>
        {web && (
          <button type="button" onClick={() => openWeb('')}>
            <Globe />
            <span>{t('browser:title')}</span>
            <small>{t('files:side.newPage')}</small>
          </button>
        )}
        <button type="button" onClick={() => show('bg')}>
          <SquareTerminal />
          <span>{t('files:bg.title')}</span>
          <small>
            {bgCount > 0
              ? t('files:side.running', { count: bgCount })
              : t('files:side.noneRunning')}
          </small>
        </button>
      </div>
      {recent.length > 0 && (
        <>
          <h3>{t('files:side.recent')}</h3>
          <ul className="new-tab-recent">
            {recent.map((item) => (
              <li key={item.key}>
                <button type="button" title={item.path} onClick={item.open}>
                  {item.icon}
                  <span>{item.name}</span>
                  <small>
                    {item.kind} · {since(item.at)}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

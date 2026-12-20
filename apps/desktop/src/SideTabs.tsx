import { useEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Folder, Maximize2, Minimize2, Plus, SquareTerminal, X } from 'lucide-react';
import { TabGroup } from './BrowserPanel.tsx';
import { browserCall, useBrowserState } from './browser.ts';
import type { PanelLayout } from './FilePanel.tsx';
import HelpLink from './HelpLink.tsx';
import { useT } from './i18n.ts';
import { IconButton } from './ui.tsx';

// What the side panel shows: the files, a page of the built-in browser, the background services, or the page a
// new tab starts on.
export type SideView = 'files' | 'web' | 'bg' | 'new';

const helpOf = {
  files: ['files', 'files:help'],
  web: ['built-in-browser', 'browser:help'],
  bg: ['bg-services', 'files:bg.help'],
  new: ['files', 'files:help'],
} as const;

// The side panel's one row of tabs, as a browser has: the files and the background services, which are always
// there, then the pages of the built-in browser, the user's and apart from them Claude's, and the new tab's page;
// `+` opens that page. The strip is one stop of the Tab key: the arrows go from tab to tab and show the one they
// reach, Home and End to the first and the last; Delete closes a page. The browser's two groups each scroll by
// themselves where there is no room, as before, and `+` stays beside them.
export default function SideTabs({
  view,
  show,
  web,
  bgCount,
  layout,
  setPage,
  close,
}: {
  view: SideView;
  show: (view: SideView) => void;
  // Whether the built-in browser is there to show pages.
  web: boolean;
  bgCount: number;
  layout: PanelLayout;
  setPage: (page: boolean) => void;
  close: () => void;
}) {
  const t = useT();
  const state = useBrowserState();
  const tabs = web && state ? state.tabs : [];
  const strip = useRef<HTMLDivElement>(null);
  // The tab the Tab key stops at: the one shown; of the browser, its page in view, or its first while one is
  // being chosen.
  const stop =
    view !== 'web'
      ? view
      : tabs.some((item) => item.id === state?.active)
        ? state!.active
        : (tabs[0]?.id ?? 'files');
  // A page closed from the keyboard: the keyboard goes on with the tab shown in its place.
  const closing = useRef(false);
  useEffect(() => {
    if (!closing.current) return;
    const next = strip.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]');
    if (!next) return;
    closing.current = false;
    next.focus();
  }, [stop, tabs.length]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = all.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    if (event.key === 'Delete' && all[at]!.dataset.tab) {
      event.preventDefault();
      closing.current = true;
      void browserCall('close', all[at]!.dataset.tab);
      return;
    }
    const to =
      event.key === 'ArrowRight'
        ? (at + 1) % all.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + all.length) % all.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? all.length - 1
              : -1;
    if (to < 0) return;
    event.preventDefault();
    all[to]!.focus();
    all[to]!.click();
  };
  const [article, title] = helpOf[view];
  return (
    <header className={`side-tabs layout-${layout}`}>
      <div
        className="side-tab-strip"
        role="group"
        aria-label={t('browser:tab.list')}
        ref={strip}
        onKeyDown={keys}
      >
        <div role="tablist" aria-label={t('files:side.panels')} className="side-tab-group">
          <SideTab
            icon={<Folder />}
            label={t('session:files.title')}
            active={view === 'files'}
            focusable={stop === 'files'}
            onSelect={() => show('files')}
          />
          <SideTab
            icon={<SquareTerminal />}
            label={t('files:bg.title')}
            active={view === 'bg'}
            focusable={stop === 'bg'}
            onSelect={() => show('bg')}
            count={bgCount}
          />
          {view === 'new' && (
            <SideTab
              icon={<Plus />}
              label={t('files:side.newTab')}
              active
              focusable
              onSelect={() => {}}
              onClose={() => show('files')}
            />
          )}
        </div>
        {state && tabs.some((item) => !item.claude) && (
          <TabGroup
            tabs={tabs.filter((item) => !item.claude)}
            state={state}
            stop={stop}
            shown={view === 'web'}
            onSelect={() => show('web')}
          />
        )}
        {state && tabs.some((item) => item.claude) && (
          <>
            <span className="browser-tab-divider" aria-hidden="true" />
            <TabGroup
              tabs={tabs.filter((item) => item.claude)}
              state={state}
              stop={stop}
              shown={view === 'web'}
              onSelect={() => show('web')}
              claude
            />
          </>
        )}
      </div>
      <IconButton
        className="side-new-tab"
        title={t('files:side.newTab')}
        onClick={() => show('new')}
      >
        <Plus />
      </IconButton>
      <span className="grow" />
      <HelpLink article={article} title={t(title)} />
      <IconButton
        title={layout === 'page' ? t('files:toSide') : t('files:toPage')}
        onClick={() => setPage(layout !== 'page')}
      >
        {layout === 'page' ? <Minimize2 /> : <Maximize2 />}
      </IconButton>
      <IconButton title={t('files:close')} onClick={close}>
        <X />
      </IconButton>
    </header>
  );
}

function SideTab({
  icon,
  label,
  active,
  focusable,
  onSelect,
  onClose,
  count = 0,
}: {
  icon: ReactNode;
  label: string;
  active: boolean;
  focusable: boolean;
  onSelect: () => void;
  onClose?: () => void;
  // How many are running, shown where there are any.
  count?: number;
}) {
  const t = useT();
  return (
    <div
      role="tab"
      tabIndex={focusable ? 0 : -1}
      aria-selected={active}
      aria-label={label}
      className={`browser-tab side-tab ${active ? 'active' : ''}`}
      title={label}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onSelect();
      }}
    >
      {icon}
      <span className="browser-tab-title">{label}</span>
      {count > 0 && (
        <span
          className="panel-count-badge side-tab-badge"
          aria-label={t('files:side.running', { count })}
        >
          {count > 9 ? '9+' : count}
        </span>
      )}
      {onClose && (
        <button
          type="button"
          className="browser-tab-close"
          tabIndex={-1}
          title={t('browser:tab.close')}
          aria-label={t('browser:tab.close')}
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
        >
          <X />
        </button>
      )}
    </div>
  );
}

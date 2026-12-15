import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Ellipsis,
  Eraser,
  ExternalLink,
  Globe,
  Hand,
  History,
  Lock,
  LockOpen,
  Settings,
  Upload,
  Maximize2,
  Minimize2,
  Play,
  Plus,
  RotateCw,
  Search,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldOff,
  ShieldQuestion,
  SquareDashedMousePointer,
  SquareTerminal,
  TriangleAlert,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import Favicon from './BrowserFavicon.tsx';
import BrowserSitesDialog from './BrowserSites.tsx';
import {
  browserCall,
  browserFreshStart,
  hostOf,
  shownAddress,
  siteOf,
  useBrowser,
  useBrowserState,
} from './browser.ts';
import type {
  BrowserAccess,
  BrowserAsk,
  BrowserCertificate,
  BrowserPick,
  BrowserSites,
  BrowserState,
  BrowserTab,
} from './browser.ts';
import HelpLink from './HelpLink.tsx';
import { localeOf, useT } from './i18n.ts';
import type { PanelLayout } from './FilePanel.tsx';
import { IconButton, Menu, Modal } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';
import './browser.css';

const mac = window.desktop?.platform === 'darwin';
const key = (letter: string) => (mac ? `⌘${letter}` : `Ctrl+${letter}`);
const below = (element: Element, alignRight = false): MenuPosition => {
  const box = element.getBoundingClientRect();
  return { x: alignRight ? box.right - 240 : box.left, y: box.bottom + 4 };
};

const accessIcon: Record<BrowserAccess, ReactNode> = {
  allow: <ShieldCheck />,
  ask: <ShieldQuestion />,
  block: <ShieldBan />,
};
// Whether a question may be answered for always: a site's, but not the files of this computer, which are asked
// about each time.
const asksAlways = (prompt: BrowserState['agent']['prompts'][number]) =>
  prompt.kind === 'site' && prompt.site !== 'file://';

export default function BrowserPanel({
  layout,
  setPage,
  close,
  toFiles,
  bg,
  onPick,
  suggest,
  opening,
  opened,
  openSettings,
}: {
  layout: PanelLayout;
  setPage: (page: boolean) => void;
  close: () => void;
  // Back to the files in the same panel.
  toFiles: () => void;
  bg?: { open: () => void; runningCount: number };
  // An element the user pointed at, for the message being written.
  onPick: (pick: BrowserPick) => void;
  // A prompt to try, put in the message field.
  suggest?: (text: string) => void;
  // Asked for from elsewhere in the window (the help): the sites and what they keep. `opened` says it is shown.
  opening?: 'sites' | null;
  opened?: () => void;
  // To the browser's page of the settings.
  openSettings?: () => void;
}) {
  const t = useT();
  // Shown only once the state has been read (App.tsx).
  const state = useBrowserState()!;
  const { tabs, agent } = state;
  const tab = tabs.find((item) => item.id === state.active) ?? null;
  const site = tab ? siteOf(tab.url) : null;

  // The page lies over the place kept for it here: a view of the main process, which is told where the place
  // is, in the window's own pixels, whenever it moves.
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = stage.current!;
    let frame = 0;
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = element.getBoundingClientRect();
        const zoom = window.desktop!.browser!.zoomFactor();
        void browserCall('panel', {
          visible: box.width > 0 && box.height > 0,
          x: box.left * zoom,
          y: box.top * zoom,
          width: box.width * zoom,
          height: box.height * zoom,
        });
      });
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    observer.observe(document.documentElement);
    addEventListener('resize', report);
    report();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      removeEventListener('resize', report);
      void browserCall('panel', { visible: false });
    };
  }, []);
  // A menu or a dialog of the window cannot be drawn over a web page, which is a view above the window's own:
  // while one is open, the page gives way to a picture of itself.
  const [frozen, setFrozen] = useState<string | null>(null);
  useEffect(() => {
    let over = false;
    let turn = 0;
    let frame = 0;
    const check = () => {
      frame = 0;
      const now = !!document.querySelector('.menu, dialog[open], .browser-over');
      if (now === over) return;
      over = now;
      const mine = ++turn;
      void browserCall<string | null>('freeze', now).then(
        (picture) => {
          if (mine === turn) setFrozen(now ? picture : null);
        },
        () => {},
      );
    };
    const observer = new MutationObserver(() => {
      frame ||= requestAnimationFrame(check);
    });
    // A dialog is put in the page first and opened after (Modal in ui.tsx opens it in an effect, which may run
    // after the check): its opening is watched for as well.
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    check();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      if (over) void browserCall('freeze', false);
    };
  }, []);

  const [menu, setMenu] = useState<(MenuPosition & { label: string; items: MenuItem[] }) | null>(
    null,
  );
  const [dialog, setDialog] = useState<'sites' | 'history' | null>(null);
  // The certificate of the page in view, shown as the information on a page shows it.
  const [certificate, setCertificate] = useState<BrowserCertificate | null | undefined>(undefined);
  // The error page's details, opened as a browser's “Advanced”.
  const [advanced, setAdvanced] = useState(false);
  useEffect(() => setAdvanced(false), [tab?.id, tab?.error]);
  useEffect(() => {
    if (!opening) return;
    setDialog(opening);
    opened?.();
  }, [opening, opened]);
  const [sites, setSites] = useState<BrowserSites | null>(null);
  const loadSites = useCallback(
    () => browserCall<BrowserSites>('sites').then(setSites, () => {}),
    [],
  );
  // What holds for the page's site, shown on the address bar: read again when the page or a choice changes.
  useEffect(() => {
    void loadSites();
  }, [loadSites, site, agent.prompts.length, state.enabled]);
  const access: BrowserAccess | null = site
    ? (sites?.sites.find((item) => item.site === site)?.effective ??
      (/^https?:\/\/(localhost|127\.|\[::1\])/.test(site) ? 'allow' : (sites?.default ?? 'ask')))
    : null;

  // The address bar shows where the page is; while it is typed in, what is typed.
  const address = useRef<HTMLInputElement>(null);
  // The bar shows the whole address once it has the keyboard, selected, so that typing replaces it. Selected as
  // the address is drawn and not a moment later (a key pressed at once is not selected along with it), and
  // again as the click that gave it the keyboard ends, which by itself would leave only a caret.
  const selecting = useRef(false);
  const clicked = useRef(false);
  const [typed, setTyped] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!selecting.current || typed === null) return;
    selecting.current = false;
    address.current?.select();
  }, [typed]);
  const [suggestions, setSuggestions] = useState<{ url: string; title: string }[]>([]);
  const suggestList = useId();
  // The suggestion chosen with the arrow keys: none (-1) whenever the list is taken away.
  const [chosen, setChosen] = useState(-1);
  // Another page in the tab, or another tab: what was typed and left is not shown in place of its address.
  // What is being typed right now stays (a page that finishes loading meanwhile does not wipe it).
  useEffect(() => {
    if (document.activeElement === address.current && document.hasFocus()) return;
    setTyped(null);
    setSuggestions([]);
    setChosen(-1);
  }, [tab?.id, tab?.url]);
  useEffect(() => {
    if (typed === null || !typed.trim()) {
      setSuggestions([]);
      setChosen(-1);
      return;
    }
    let live = true;
    void browserCall<{ url: string; title: string }[]>('suggest', typed).then(
      (found) => live && (setSuggestions(found), setChosen(-1)),
    );
    return () => {
      live = false;
    };
  }, [typed]);
  const go = (input: string) => {
    setTyped(null);
    setSuggestions([]);
    setChosen(-1);
    address.current?.blur();
    if (!input.trim()) return;
    if (tab) void browserCall('navigate', tab.id, input);
    else void browserCall('open', input);
  };
  const suggesting = suggestions.length > 0 && typed !== null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    go((chosen >= 0 ? suggestions[chosen]?.url : undefined) ?? typed ?? tab?.url ?? '');
  };

  const [finding, setFinding] = useState<string | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  // The tab whose page has words marked by the search, until the search is ended.
  const searched = useRef<string | null>(null);
  const find = (text: string, options?: { forward?: boolean; next?: boolean }) => {
    if (!tab) return;
    searched.current = text ? tab.id : null;
    void browserCall('find', tab.id, text, options);
  };
  const closeFind = () => {
    setFinding(null);
    find('');
  };
  // Another tab: the bar closes, and the page left keeps no marks of the search.
  useEffect(() => {
    if (finding !== null) setFinding(null);
    if (searched.current && searched.current !== tab?.id)
      void browserCall('find', searched.current, '');
    searched.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab?.id]);

  const [picking, setPicking] = useState(false);
  const pick = useCallback(async () => {
    if (!tab?.url || tab.error) return;
    setPicking(true);
    try {
      const found = await browserCall<BrowserPick | null>('pick', tab.id);
      if (found) onPick(found);
    } finally {
      setPicking(false);
    }
  }, [tab?.id, tab?.url, tab?.error, onPick]);
  const cancelPick = () => void browserCall('cancelPick');

  // What a web page asks of these controls, with its own keys and menu.
  const asked = useRef<(what: BrowserAsk) => void>(() => {});
  asked.current = (what) => {
    if (what === 'address') {
      address.current?.focus();
      address.current?.select();
    } else if (what === 'find') {
      setFinding((current) => current ?? '');
      requestAnimationFrame(() => findInput.current?.focus());
    } else if (what === 'pick') void pick();
    else if (what === 'picker-cancel') cancelPick();
  };
  useEffect(() => window.desktop!.browser!.onAsk((what) => asked.current(what as BrowserAsk)), []);

  const setAccess = (value: BrowserAccess | 'default') => {
    if (site) void browserCall('setSite', site, value).then(loadSites);
  };
  const siteMenu = async (element: Element) => {
    if (!site || !tab) return;
    const place = below(element);
    // What the site has kept changes as the page is used: read at the moment it is asked for.
    const fresh = await browserCall<BrowserSites>('sites').catch(() => sites);
    setSites(fresh);
    const current = fresh?.sites.find((item) => item.site === site);
    const chosenAccess = current?.effective ?? access;
    // How safe the connection is, as a browser says it first of a site; its certificate a click away.
    const security = tab.security;
    const showCertificate = () =>
      void browserCall<BrowserCertificate | null>('certificate', tab.id).then(setCertificate);
    setMenu({
      label: t('browser:access.title'),
      ...place,
      items: [
        ...(security
          ? [
              {
                label: t(`browser:security.${security}`),
                detail: t(`browser:security.${security}Detail`),
                icon: security === 'secure' ? <Lock /> : <LockOpen />,
                danger: security === 'passed' || security === 'refused',
                run: security === 'plain' ? () => {} : showCertificate,
              },
              ...(security === 'passed'
                ? [
                    {
                      label: t('browser:security.warnAgain'),
                      icon: <ShieldAlert />,
                      run: () => void browserCall('warnAgain', tab.id),
                    },
                  ]
                : []),
            ]
          : []),
        ...(['allow', 'ask', 'block'] as const).map((value, index) => ({
          label: t(`browser:access.${value}`),
          icon: accessIcon[value],
          checked: chosenAccess === value,
          separated: !!security && index === 0,
          run: () => setAccess(value),
        })),
        {
          label: t('browser:site.clear'),
          detail:
            current && current.cookies > 0
              ? t(current.session ? 'browser:site.signedIn' : 'browser:site.cookies', {
                  count: current.cookies,
                })
              : undefined,
          icon: <Eraser />,
          separated: true,
          danger: true,
          run: () => void browserCall('clearSite', site).then(loadSites),
        },
        {
          label: t('browser:menu.sites'),
          icon: <ShieldCheck />,
          run: () => setDialog('sites'),
        },
      ],
    });
  };
  const moreMenu = (element: Element) =>
    setMenu({
      label: t('browser:menu.more'),
      ...below(element, true),
      items: [
        {
          label: t('browser:tab.new'),
          icon: <Plus />,
          hint: key('T'),
          run: () => void browserCall('open', ''),
        },
        {
          label: t('browser:menu.find'),
          icon: <Search />,
          hint: key('F'),
          disabled: !tab?.url,
          run: () => asked.current('find'),
        },
        {
          label: t('browser:menu.zoomIn'),
          icon: <ZoomIn />,
          hint: key('+'),
          separated: true,
          disabled: !tab?.url,
          run: () => tab && void browserCall('zoom', tab.id, 1),
        },
        {
          label: t('browser:menu.zoomOut'),
          icon: <ZoomOut />,
          hint: key('-'),
          disabled: !tab?.url,
          run: () => tab && void browserCall('zoom', tab.id, -1),
        },
        ...(tab?.zoom
          ? [
              {
                label: t('browser:menu.zoomReset'),
                hint: `${Math.round(Math.pow(1.2, tab.zoom * 0.5) * 100)}%`,
                run: () => void browserCall('zoom', tab.id, 0),
              },
            ]
          : []),
        {
          label: t('browser:menu.sites'),
          icon: <ShieldCheck />,
          separated: true,
          run: () => setDialog('sites'),
        },
        { label: t('browser:menu.history'), icon: <History />, run: () => setDialog('history') },
        {
          label: t('browser:menu.copyAddress'),
          icon: <Copy />,
          separated: true,
          disabled: !tab?.url,
          run: () => tab && void window.desktop!.copyText(tab.url),
        },
        {
          label: t('browser:menu.external'),
          icon: <ExternalLink />,
          disabled: !site,
          run: () => tab && void window.desktop!.openExternal(tab.url),
        },
        ...(openSettings
          ? [
              {
                label: t('browser:menu.settings'),
                icon: <Settings />,
                separated: true,
                run: openSettings,
              },
            ]
          : []),
      ],
    });
  // Where the menu of downloads is open. Its items are made from the downloads as they are at each drawing, so
  // that it follows a download that goes on (or ends) while it is open.
  const [downloadsAt, setDownloadsAt] = useState<MenuPosition | null>(null);
  const downloadItems = state.downloads.map((item): MenuItem => ({
    id: item.id,
    label: item.name,
    detail:
      item.state === 'progressing'
        ? item.total
          ? `${Math.round((item.received / item.total) * 100)}%`
          : t('browser:downloads.going')
        : t(`browser:downloads.${item.state}`),
    icon: <Download />,
    run: () =>
      void browserCall('download', item.id, item.state === 'progressing' ? 'cancel' : 'show'),
  }));
  const downloading = state.downloads.some((item) => item.state === 'progressing');

  const claudeTab = tabs.find((item) => item.id === agent.tab);
  const claudeElsewhere = agent.busy && claudeTab && claudeTab.id !== tab?.id;
  const statusText = agent.takeover
    ? t('browser:takeover.mine')
    : agent.action
      ? t(`browser:status.${agent.action.kind}`, { host: agent.action.text })
      : t('browser:status.run');
  const active = agent.busy || agent.takeover;

  // The strip of tabs is one stop of the Tab key, on the tab in view. The arrows go from tab to tab as the tabs
  // stand, the user's and then Claude's, as one row (from the last round to the first), and turn to the tab they
  // reach; Home and End to the first and the last. Delete closes the tab, and the keyboard goes on with the tab
  // shown in its place.
  const strip = useRef<HTMLDivElement>(null);
  const stop = tabs.some((item) => item.id === state.active) ? state.active : (tabs[0]?.id ?? null);
  const closing = useRef(false);
  useEffect(() => {
    if (!closing.current) return;
    closing.current = false;
    strip.current?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')?.focus();
  }, [stop, tabs.length]);
  const tabKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = all.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    if (event.key === 'Delete') {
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
    void browserCall('select', all[to]!.dataset.tab);
  };

  return (
    <div
      className={`browser-panel layout-${layout} ${tab?.busy && !agent.takeover ? 'by-claude' : ''}`}
    >
      <header className="file-panel-head browser-head">
        {/* The user's tabs, where a new one goes, and apart from them Claude's: the two do not take each
            other's tabs by mistake. */}
        <div
          className="browser-tabs"
          role="group"
          aria-label={t('browser:tab.list')}
          ref={strip}
          onKeyDown={tabKeys}
        >
          <TabGroup tabs={tabs.filter((item) => !item.claude)} state={state} stop={stop} />
          <IconButton
            className="browser-new-tab"
            title={`${t('browser:tab.new')} (${key('T')})`}
            onClick={() => void browserCall('open', '')}
          >
            <Plus />
          </IconButton>
          {tabs.some((item) => item.claude) && (
            <>
              <span className="browser-tab-divider" aria-hidden="true" />
              <TabGroup
                tabs={tabs.filter((item) => item.claude)}
                state={state}
                stop={stop}
                claude
              />
            </>
          )}
        </div>
        <span className="grow" />
        <IconButton
          className="browser-mode-toggle active"
          title={t('browser:toFiles')}
          aria-pressed
          onClick={toFiles}
        >
          <Globe />
        </IconButton>
        {bg && (
          <IconButton className="bg-mode-toggle" title={t('files:bg.title')} onClick={bg.open}>
            <SquareTerminal />
            {bg.runningCount > 0 && (
              <span className="panel-count-badge" aria-hidden="true">
                {bg.runningCount > 9 ? '9+' : bg.runningCount}
              </span>
            )}
          </IconButton>
        )}
        <HelpLink article="built-in-browser" title={t('browser:help')} />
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

      <div className="browser-toolbar">
        <IconButton
          title={t('browser:nav.back')}
          disabled={!tab?.canGoBack}
          onClick={() => tab && void browserCall('back', tab.id)}
        >
          <ArrowLeft />
        </IconButton>
        <IconButton
          title={t('browser:nav.forward')}
          disabled={!tab?.canGoForward}
          onClick={() => tab && void browserCall('forward', tab.id)}
        >
          <ArrowRight />
        </IconButton>
        <IconButton
          title={tab?.loading ? t('browser:nav.stop') : t('browser:nav.reload')}
          disabled={!tab?.url}
          onClick={() => tab && void browserCall(tab.loading ? 'stop' : 'reload', tab.id)}
        >
          {tab?.loading ? <X /> : <RotateCw />}
        </IconButton>
        <form className={`browser-address ${typed !== null ? 'editing' : ''}`} onSubmit={submit}>
          {site && access ? (
            <button
              type="button"
              className={`browser-site-chip access-${state.enabled ? access : 'off'}`}
              title={`${t('browser:access.title')} · ${hostOf(site)}`}
              aria-label={t('browser:access.title')}
              aria-haspopup="menu"
              onClick={(event) => void siteMenu(event.currentTarget)}
            >
              {state.enabled ? accessIcon[access] : <ShieldOff />}
            </button>
          ) : (
            <span className="browser-site-chip plain" aria-hidden="true">
              <Search />
            </span>
          )}
          {/* A browser says so of a page whose connection is not safe, beside its address. */}
          {typed === null && tab?.security && tab.security !== 'secure' && (
            <button
              type="button"
              className={`browser-not-secure ${tab.security}`}
              onClick={(event) => void siteMenu(event.currentTarget)}
            >
              {t('browser:security.notSecure')}
            </button>
          )}
          <input
            ref={address}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggesting}
            aria-controls={suggesting ? suggestList : undefined}
            aria-activedescendant={
              suggesting && chosen >= 0 ? `${suggestList}-${chosen}` : undefined
            }
            aria-label={t('browser:address')}
            placeholder={t('browser:address')}
            spellCheck={false}
            autoComplete="off"
            value={typed ?? (tab?.url ? shownAddress(tab.url) : '')}
            onFocus={() => {
              // Back to what was being typed.
              if (typed !== null) return;
              selecting.current = true;
              clicked.current = true;
              setTyped(tab?.url ?? '');
            }}
            onMouseUp={(event) => {
              if (!clicked.current) return;
              clicked.current = false;
              // A drag over part of the address is the user's own selection.
              if (event.currentTarget.selectionStart === event.currentTarget.selectionEnd)
                event.currentTarget.select();
            }}
            onBlur={() => {
              setSuggestions([]);
              setChosen(-1);
              // The keyboard gone to another program, or to the web page for a moment, is not the user giving
              // up what they were typing: that is kept until they are back, or the tab shows another page.
              if (document.hasFocus()) setTyped(null);
            }}
            onChange={(event) => {
              selecting.current = false;
              clicked.current = false;
              setTyped(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setTyped(null);
                event.currentTarget.blur();
                if (tab?.url) void browserCall('focus', tab.id);
              } else if (
                suggestions.length &&
                (event.key === 'ArrowDown' || event.key === 'ArrowUp')
              ) {
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                setChosen((current) => {
                  const next = current + step;
                  return next < -1
                    ? suggestions.length - 1
                    : next >= suggestions.length
                      ? -1
                      : next;
                });
              }
            }}
          />
          {suggesting && (
            <ul id={suggestList} className="browser-suggest browser-over" role="listbox">
              {suggestions.map((item, index) => (
                <li
                  key={item.url}
                  id={`${suggestList}-${index}`}
                  role="option"
                  aria-selected={index === chosen}
                  className={index === chosen ? 'active' : ''}
                  // Before the field loses the focus, which would take the list away.
                  onPointerDown={(event) => {
                    event.preventDefault();
                    go(item.url);
                  }}
                >
                  <Favicon tab={item} />
                  <span>{item.title || shownAddress(item.url)}</span>
                  <small>{shownAddress(item.url)}</small>
                </li>
              ))}
            </ul>
          )}
        </form>
        <IconButton
          className={`browser-pick ${picking ? 'active' : ''}`}
          title={picking ? t('browser:pick.cancel') : `${t('browser:pick.start')}`}
          aria-pressed={picking}
          disabled={!tab?.url || !!tab.error}
          onClick={() => (picking ? cancelPick() : void pick())}
        >
          <SquareDashedMousePointer />
        </IconButton>
        {state.downloads.length > 0 && (
          <IconButton
            className={downloading ? 'browser-downloading' : ''}
            title={t('browser:downloads.title')}
            onClick={(event) => setDownloadsAt(below(event.currentTarget, true))}
          >
            <Download />
          </IconButton>
        )}
        <IconButton
          title={t('browser:menu.more')}
          onClick={(event) => moreMenu(event.currentTarget)}
        >
          <Ellipsis />
        </IconButton>
        <div className={`browser-progress ${tab?.loading ? 'on' : ''}`} aria-hidden="true" />
      </div>

      {finding !== null && (
        <form
          className="browser-find"
          onSubmit={(event) => {
            event.preventDefault();
            find(finding, { next: true });
          }}
        >
          <Search />
          <input
            ref={findInput}
            aria-label={t('browser:menu.find')}
            placeholder={t('browser:menu.find')}
            value={finding}
            onChange={(event) => {
              setFinding(event.target.value);
              find(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') closeFind();
              if (event.key === 'Enter' && event.shiftKey) {
                event.preventDefault();
                find(finding, { next: true, forward: false });
              }
            }}
          />
          {tab?.found && finding && (
            <small>
              {tab.found.current}/{tab.found.total}
            </small>
          )}
          <IconButton
            title={t('browser:find.previous')}
            onClick={() => find(finding, { next: true, forward: false })}
          >
            <ChevronUp />
          </IconButton>
          <IconButton title={t('browser:find.next')} onClick={() => find(finding, { next: true })}>
            <ChevronDown />
          </IconButton>
          <IconButton title={t('common:close')} onClick={closeFind}>
            <X />
          </IconButton>
        </form>
      )}

      {agent.prompts.map((prompt) => (
        <div className="browser-notice ask" role="alert" key={prompt.id}>
          {prompt.kind === 'site' ? (
            <ShieldQuestion />
          ) : prompt.kind === 'download' ? (
            <Download />
          ) : (
            <Upload />
          )}
          <span className="browser-notice-text">
            {prompt.kind === 'site' ? (
              <>
                {t('browser:prompt.ask')} <b>{prompt.host}</b>
              </>
            ) : (
              <>
                {t(`browser:prompt.${prompt.kind}`)} <b>{prompt.names?.join(', ')}</b>
                {prompt.host && <small> · {prompt.host}</small>}
              </>
            )}
          </span>
          <button
            type="button"
            className={`button compact ${asksAlways(prompt) ? '' : 'primary'}`}
            onClick={() => void browserCall('decide', prompt.id, 'once')}
          >
            {prompt.kind === 'site' ? t('browser:prompt.once') : t('browser:prompt.allow')}
          </button>
          {asksAlways(prompt) && (
            <button
              type="button"
              className="button compact primary"
              onClick={() => void browserCall('decide', prompt.id, 'always')}
            >
              {t('browser:prompt.always')}
            </button>
          )}
          <IconButton
            title={t('browser:prompt.deny')}
            onClick={() => void browserCall('decide', prompt.id, 'deny')}
          >
            <X />
          </IconButton>
        </div>
      ))}
      {agent.handoff && (
        <div className="browser-notice handoff" role="alert">
          <Hand />
          <span className="browser-notice-text">{agent.handoff.text}</span>
          <button
            type="button"
            className="button compact primary"
            onClick={() => void browserCall('handoff', agent.handoff!.id, 'done')}
          >
            {t('browser:handoff.done')}
          </button>
          <IconButton
            title={t('browser:handoff.cancel')}
            onClick={() => void browserCall('handoff', agent.handoff!.id, 'cancel')}
          >
            <X />
          </IconButton>
        </div>
      )}

      <div className="browser-stage-frame">
        <div className="browser-stage" ref={stage}>
          {!tab || !tab.url ? (
            <StartPage open={go} suggest={suggest} />
          ) : tab.error && tab.certificate ? (
            <CertificateWarning
              tab={tab}
              certificate={tab.certificate}
              advanced={advanced}
              setAdvanced={setAdvanced}
              back={() => void browserCall('back', tab.id)}
            />
          ) : tab.error ? (
            <div className="browser-message">
              <TriangleAlert />
              <b>{t(tab.crashed ? 'browser:error.crashed' : 'browser:error.title')}</b>
              <small>
                {tab.crashed
                  ? hostOf(tab.url)
                  : `${hostOf(tab.error.url)} · ${tab.error.description}`}
              </small>
              <button
                type="button"
                className="button compact"
                onClick={() => void browserCall('reload', tab.id)}
              >
                <RotateCw />
                {t('common:retry')}
              </button>
            </div>
          ) : (
            frozen && <img className="browser-frozen" src={frozen} alt="" />
          )}
        </div>
      </div>

      <footer className={`browser-status ${agent.takeover ? 'mine' : active ? 'active' : ''}`}>
        {active || claudeElsewhere ? (
          <>
            {agent.takeover ? <Hand /> : <BusyDot />}
            <span className="browser-status-text" role="status">
              {statusText}
            </span>
            {claudeElsewhere && (
              <button
                type="button"
                className="browser-status-link"
                onClick={() => void browserCall('select', claudeTab.id)}
              >
                <Favicon tab={claudeTab} />
                <span>{claudeTab.title || hostOf(claudeTab.url)}</span>
              </button>
            )}
          </>
        ) : (
          <span className="browser-status-text">{tab?.target ? shownAddress(tab.target) : ''}</span>
        )}
        <span className="grow" />
        {tab?.zoom ? <small>{Math.round(Math.pow(1.2, tab.zoom * 0.5) * 100)}%</small> : null}
        {active && !agent.handoff && (
          <button
            type="button"
            className={`button compact ${agent.takeover ? 'primary' : ''}`}
            onClick={() => void browserCall('takeover', !agent.takeover)}
          >
            {agent.takeover ? <Play /> : <Hand />}
            {t(agent.takeover ? 'browser:takeover.give' : 'browser:takeover.take')}
          </button>
        )}
      </footer>
      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
      {downloadsAt && (
        <Menu
          label={t('browser:downloads.title')}
          {...downloadsAt}
          items={downloadItems}
          onClose={() => setDownloadsAt(null)}
        />
      )}
      {dialog === 'sites' && (
        <BrowserSitesDialog
          state={state}
          onClose={() => {
            setDialog(null);
            void loadSites();
          }}
        />
      )}
      {dialog === 'history' && <HistoryDialog open={go} onClose={() => setDialog(null)} />}
      {certificate !== undefined && (
        <CertificateDialog
          certificate={certificate}
          host={tab ? hostOf(tab.url) : ''}
          onClose={() => setCertificate(undefined)}
        />
      )}
    </div>
  );
}

// The dot that says Claude is at work in the browser: still, but for a ring spread from it as Claude starts after a
// pause (browser.css).
function BusyDot() {
  const [fresh] = useState(browserFreshStart);
  return <span className={`browser-pulse ${fresh ? 'fresh' : ''}`} aria-hidden="true" />;
}
// The same where the browser is not in view (the title bar, the files' panel), drawn again by itself as Claude
// starts and ends each call, not with what is around it.
export function BrowserBusyDot() {
  return useBrowser((state) => !!state?.agent.busy) ? <BusyDot /> : null;
}

// One group of the tab strip, the user's or Claude's (`claude`), each in the order the tabs were opened. A
// group too long for its room scrolls by itself, so that the other stays in view; the tab in view is kept in view.
function TabGroup({
  tabs,
  state,
  stop,
  claude = false,
}: {
  tabs: BrowserTab[];
  state: BrowserState;
  // The tab the Tab key stops at.
  stop: string | null;
  claude?: boolean;
}) {
  const t = useT();
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current
      ?.querySelector('.browser-tab.active')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.active, tabs.length]);
  return (
    <div
      ref={strip}
      role="tablist"
      aria-label={t(claude ? 'browser:tab.claudeGroup' : 'browser:tab.mine')}
      className={`browser-tab-group ${claude ? 'claude' : 'mine'}`}
      onWheel={(event) => {
        if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
      }}
    >
      {claude && (
        <span className="browser-tab-mark" title={t('browser:tab.claudeGroup')}>
          <Bot aria-hidden="true" />
        </span>
      )}
      {tabs.map((item) => (
        <TabButton
          key={item.id}
          tab={item}
          active={item.id === state.active}
          focusable={item.id === stop}
          claude={item.id === state.agent.tab && (state.agent.busy || item.busy)}
        />
      ))}
    </div>
  );
}

function TabButton({
  tab,
  active,
  focusable,
  claude,
}: {
  tab: BrowserTab;
  active: boolean;
  focusable: boolean;
  claude: boolean;
}) {
  const t = useT();
  const title = tab.title || (tab.url ? shownAddress(tab.url) : t('browser:tab.new'));
  return (
    <div
      role="tab"
      tabIndex={focusable ? 0 : -1}
      data-tab={tab.id}
      aria-selected={active}
      className={`browser-tab ${active ? 'active' : ''} ${claude ? 'claude' : ''}`}
      title={claude ? `${title} · ${t('browser:tab.claude')}` : title}
      onClick={() => void browserCall('select', tab.id)}
      onAuxClick={(event) => {
        if (event.button === 1) void browserCall('close', tab.id);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') void browserCall('select', tab.id);
      }}
    >
      {tab.loading ? (
        <span className="browser-spinner" aria-hidden="true" />
      ) : (
        <Favicon tab={tab} />
      )}
      <span className="browser-tab-title">{title}</span>
      {claude && <BusyDot />}
      <button
        type="button"
        className="browser-tab-close"
        tabIndex={-1}
        title={t('browser:tab.close')}
        aria-label={t('browser:tab.close')}
        onClick={(event) => {
          event.stopPropagation();
          void browserCall('close', tab.id);
        }}
      >
        <X />
      </button>
    </div>
  );
}

// What an empty tab shows: the sites been to most, and something to ask Claude for.
function StartPage({
  open,
  suggest,
}: {
  open: (input: string) => void;
  suggest?: (text: string) => void;
}) {
  const t = useT();
  const [sites, setSites] = useState<{ url: string; title: string }[]>([]);
  useEffect(() => {
    void browserCall<{ url: string; title: string }[]>('topSites').then(setSites, () => {});
  }, []);
  return (
    <div className="browser-start">
      <Globe className="browser-start-mark" />
      {sites.length > 0 && (
        <div className="browser-top-sites">
          {sites.map((item) => (
            <button type="button" key={item.url} title={item.url} onClick={() => open(item.url)}>
              <Favicon tab={item} />
              <span>{hostOf(item.url).replace(/^www\./, '')}</span>
            </button>
          ))}
        </div>
      )}
      {suggest && (
        <div className="browser-try">
          <small>{t('browser:start.try')}</small>
          {(['read', 'test'] as const).map((name) => (
            <button
              type="button"
              className="chip"
              key={name}
              onClick={() => suggest(t(`browser:start.prompt.${name}`))}
            >
              {t(`browser:start.prompt.${name}`)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// A page refused for its certificate, as a browser warns of it: what may be wrong, the error's name, and behind
// “Advanced” the way on past it where a browser gives one, or why there is none.
function CertificateWarning({
  tab,
  certificate,
  advanced,
  setAdvanced,
  back,
}: {
  tab: BrowserTab;
  certificate: NonNullable<BrowserTab['certificate']>;
  advanced: boolean;
  setAdvanced: (open: boolean) => void;
  back: () => void;
}) {
  const t = useT();
  const host = hostOf(tab.error?.url ?? tab.url);
  const { error, passable, why } = certificate;
  const kind = /COMMON_NAME/.test(error)
    ? 'name'
    : /DATE_INVALID/.test(error)
      ? 'date'
      : /AUTHORITY_INVALID/.test(error)
        ? 'authority'
        : 'other';
  return (
    <div className="browser-message browser-certificate-warning" role="alert">
      <ShieldAlert />
      <b>{t('browser:certificate.title')}</b>
      <small>{t('browser:certificate.risk', { host })}</small>
      <code>{error.replace(/^net::/, 'NET::')}</code>
      <div className="browser-message-actions">
        <button
          type="button"
          className="button compact"
          aria-expanded={advanced}
          onClick={() => setAdvanced(!advanced)}
        >
          {t(advanced ? 'browser:certificate.hide' : 'browser:certificate.advanced')}
        </button>
        <button
          type="button"
          className="button compact primary"
          onClick={tab.canGoBack ? back : () => void browserCall('reload', tab.id)}
        >
          {tab.canGoBack ? t('browser:certificate.back') : t('common:retry')}
        </button>
      </div>
      {advanced && (
        <div className="browser-certificate-advanced">
          <small>{t(`browser:certificate.why.${kind}`, { host })}</small>
          {passable ? (
            <button
              type="button"
              className="browser-certificate-proceed"
              onClick={() => void browserCall('proceed', tab.id)}
            >
              {t('browser:certificate.proceed', { host })}
            </button>
          ) : passable === false ? (
            <small>
              {t(why === 'strict' ? 'browser:certificate.strict' : 'browser:certificate.invalid', {
                host,
              })}
            </small>
          ) : null}
        </div>
      )}
    </div>
  );
}

// The certificate of the page in view: whose it is, who vouched for it, until when, and its fingerprint.
function CertificateDialog({
  certificate,
  host,
  onClose,
}: {
  certificate: BrowserCertificate | null;
  host: string;
  onClose: () => void;
}) {
  const t = useT();
  const day = (at: string) => new Date(at).toLocaleString(localeOf(t));
  const named = (name: string, organization: string | null) =>
    organization && organization !== name
      ? t('browser:certificate.named', { name, organization })
      : name;
  return (
    <Modal title={t('browser:certificate.dialog', { host })} onClose={onClose}>
      <div className="browser-dialog browser-certificate">
        {!certificate ? (
          <p className="muted">{t('browser:certificate.unknown')}</p>
        ) : (
          <>
            <p className={certificate.trusted ? 'muted' : 'error-text'}>
              {t(
                certificate.trusted
                  ? 'browser:certificate.valid'
                  : certificate.passed
                    ? 'browser:certificate.notTrustedPassed'
                    : 'browser:certificate.notTrusted',
              )}
            </p>
            <dl>
              <dt>{t('browser:certificate.subject')}</dt>
              <dd>{named(certificate.subject, certificate.organization)}</dd>
              <dt>{t('browser:certificate.issuer')}</dt>
              <dd>{named(certificate.issuer, certificate.issuerOrganization)}</dd>
              <dt>{t('browser:certificate.validity')}</dt>
              <dd>
                {day(certificate.validFrom)} – {day(certificate.validTo)}
              </dd>
              {certificate.names.length > 0 && (
                <>
                  <dt>{t('browser:certificate.names')}</dt>
                  <dd>{certificate.names.join(', ')}</dd>
                </>
              )}
              <dt>{t('browser:certificate.fingerprint')}</dt>
              <dd>
                {/* In two halves, as a browser shows it, not broken inside a pair. */}
                <code>
                  {certificate.fingerprint.slice(0, 47)}
                  <br />
                  {certificate.fingerprint.slice(48)}
                </code>
              </dd>
            </dl>
          </>
        )}
      </div>
    </Modal>
  );
}

export function HistoryDialog({
  open,
  onClose,
}: {
  open: (url: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [entries, setEntries] = useState<{ url: string; title: string; at: number }[] | null>(null);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    void browserCall<{ url: string; title: string; at: number }[]>('history').then(setEntries);
  }, []);
  const words = filter.trim().toLowerCase();
  const shown = (entries ?? []).filter(
    (entry) =>
      !words ||
      entry.url.toLowerCase().includes(words) ||
      entry.title.toLowerCase().includes(words),
  );
  return (
    <Modal title={t('browser:menu.history')} onClose={onClose}>
      <div className="browser-dialog">
        <label className="browser-filter">
          <Search />
          <input
            autoFocus
            aria-label={t('browser:history.filter')}
            placeholder={t('browser:history.filter')}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
        <ul className="browser-history">
          {shown.map((entry) => (
            <li key={entry.url}>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  open(entry.url);
                }}
              >
                <Favicon tab={entry} />
                <span>{entry.title || shownAddress(entry.url)}</span>
                <small>{shownAddress(entry.url)}</small>
              </button>
            </li>
          ))}
          {entries && !shown.length && <li className="muted">{t('browser:history.empty')}</li>}
        </ul>
      </div>
    </Modal>
  );
}

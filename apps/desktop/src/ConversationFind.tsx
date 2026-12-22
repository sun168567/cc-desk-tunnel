import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { RefObject } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Bot,
  Brain,
  CaseSensitive,
  Check,
  ListFilter,
  LoaderCircle,
  Regex,
  ScrollText,
  Search,
  SquareTerminal,
  User,
  WholeWord,
  X,
} from 'lucide-react';
import { useT } from './i18n.ts';
import {
  blockMatches,
  defaultScope,
  findKinds,
  inSight,
  MATCH_LIMIT,
  reveal,
  reveals,
  scopeSelector,
} from './conversationSearch.ts';
import { findPattern } from './conversationSearch.ts';
import type { BlockMatch, FindKind, FindOptions, FindTarget } from './conversationSearch.ts';
import HelpLink from './HelpLink.tsx';
import { show } from './shortcuts.ts';
import { IconButton, Menu } from './ui.tsx';
import type { MenuPosition } from './ui.tsx';

// What the conversation is being searched for, held outside React's state: a key typed reaches the folds that may
// hold a match, and only those whose answer changes are drawn again, not the whole conversation.
export type FindStore = {
  get: () => FindTarget | null;
  set: (target: FindTarget | null) => void;
  subscribe: (listener: () => void) => () => void;
};
export function createFindStore(): FindStore {
  let target: FindTarget | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => target,
    set: (next) => {
      if (next === target) return;
      target = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export const FindContext = createContext<FindStore | null>(null);
export type FindParts = readonly (readonly [FindKind, string | undefined])[];
const unsubscribed = () => () => {};
// Whether a fold holding these parts opens for the find going on.
export function useReveals(parts: FindParts) {
  const store = useContext(FindContext);
  return useSyncExternalStore(store?.subscribe ?? unsubscribed, () =>
    reveals(parts, store?.get() ?? null),
  );
}
// Whether anything is being searched for.
export function useSearching(store: FindStore) {
  return useSyncExternalStore(store.subscribe, () => !!store.get());
}

// How the find was last set up, kept while the program runs, as the file panel's find is.
export const findMemory: { options: FindOptions; scope: FindKind[] } = {
  options: { caseSensitive: false, wholeWord: false, regexp: false },
  scope: [...defaultScope],
};

const kindIcons: Record<FindKind, typeof Bot> = {
  user: User,
  assistant: Bot,
  thinking: Brain,
  toolInput: SquareTerminal,
  toolOutput: ScrollText,
};
// The toggles, with the keys an editor gives them.
const toggles: { option: keyof FindOptions; key: string; Icon: typeof Bot }[] = [
  { option: 'caseSensitive', key: 'Alt+KeyC', Icon: CaseSensitive },
  { option: 'wholeWord', key: 'Alt+KeyW', Icon: WholeWord },
  { option: 'regexp', key: 'Alt+KeyR', Icon: Regex },
];
const toggleLabels = {
  caseSensitive: 'session:find.matchCase',
  wholeWord: 'session:find.wholeWord',
  regexp: 'session:find.regexp',
} as const;

type Found = BlockMatch & { block: Element };
export type FindHistory = { hasEarlier: boolean; busy: boolean; first: number };

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

// The match a new search starts from: the first in view, else the last above it, else the first below. Matches are
// in the order they are drawn, top to bottom.
function nearest(all: Found[], scroller: HTMLElement) {
  const view = scroller.getBoundingClientRect();
  let low = 0;
  let high = all.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (all[middle].range.getBoundingClientRect().bottom < view.top) low = middle + 1;
    else high = middle;
  }
  if (low === all.length) return all.length - 1;
  if (all[low].range.getBoundingClientRect().top <= view.bottom) return low;
  return Math.max(0, low - 1);
}

export default function ConversationFind({
  highlights = 'conversation',
  store,
  root,
  scroll,
  close,
  request,
  history,
  loadEarlier,
}: {
  highlights?: 'conversation' | 'subagent';
  store: FindStore;
  root: RefObject<HTMLDivElement | null>;
  scroll: RefObject<HTMLDivElement | null>;
  close: () => void;
  request: number;
  // How much of the session is loaded; only that is searched, until the find goes on into earlier pages.
  history: FindHistory;
  // Loads the page before the first one loaded; false when it could not.
  loadEarlier: () => Promise<boolean>;
}) {
  const t = useT();
  const [query, change] = useState('');
  const [options, keepOptions] = useState(findMemory.options);
  const [scope, keepScope] = useState(findMemory.scope);
  const setOptions = (value: FindOptions) => {
    findMemory.options = value;
    keepOptions(value);
  };
  const setScope = (value: FindKind[]) => {
    findMemory.scope = value;
    keepScope(value);
  };
  const made = useMemo(() => findPattern(query, options), [query, options]);
  const target = useMemo(
    () => (made && 'pattern' in made ? { pattern: made.pattern, scope: new Set(scope) } : null),
    [made, scope],
  );
  // Before the page is drawn: the folds open in the same frame.
  useLayoutEffect(() => store.set(target), [store, target]);
  useLayoutEffect(() => () => store.set(null), [store]);
  const input = useRef<HTMLInputElement>(null);
  const found = useRef<Found[]>([]);
  const active = useRef(0);
  // The current match, known again after the conversation is searched anew: its piece and where it starts there.
  const known = useRef<{ block: Element; at: number } | null>(null);
  const recount = useRef(() => {});
  const [result, setResult] = useState({ index: 0, count: 0 });
  // Pages loaded while looking back; null when not looking.
  const [seeking, setSeeking] = useState<number | null>(null);
  const [ending, setEnding] = useState<'reached' | 'failed' | null>(null);
  const [menu, setMenu] = useState<MenuPosition | null>(null);
  const seek = useRef<object | null>(null);
  // Read while looking back, across the drawings each page brings.
  const historyNow = useRef(history);
  historyNow.current = history;
  const loadNow = useRef(loadEarlier);
  loadNow.current = loadEarlier;
  const pattern = made && 'pattern' in made ? made.pattern : null;
  const error = made && 'error' in made ? made.error : null;
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [request]);

  const select = (index: number, scrollTo: boolean) => {
    const all = found.current;
    active.current = all.length ? Math.max(0, Math.min(index, all.length - 1)) : 0;
    const current = all[active.current];
    known.current = current ? { block: current.block, at: current.at } : null;
    const highlight = new Highlight(...(current ? [current.range] : []));
    highlight.priority = 1;
    CSS.highlights.set(highlights + '-current', highlight);
    setResult({ index: current ? active.current + 1 : 0, count: all.length });
    const box = scroll.current;
    if (!current || !scrollTo || !box) return;
    reveal(current.range, box);
    // What is drawn late (a reply's Markdown, a picture) can move it again.
    requestAnimationFrame(() => {
      if (found.current[active.current] === current && !inSight(current.range))
        reveal(current.range, box);
    });
  };

  const stopSeeking = () => {
    seek.current = null;
    setSeeking(null);
  };
  // Loads earlier pages until one holds a match before the current one, or the session has no more.
  const seekEarlier = async () => {
    if (seek.current || !historyNow.current.hasEarlier) return;
    const token = {};
    seek.current = token;
    setSeeking(0);
    setEnding(null);
    const anchor = known.current;
    let pages = 0;
    try {
      while (seek.current === token) {
        const now = historyNow.current;
        if (!now.hasEarlier) {
          setEnding('reached');
          return;
        }
        if (now.busy) {
          await frame();
          continue;
        }
        const before = now.first;
        if (!(await loadNow.current())) {
          if (seek.current === token) setEnding('failed');
          return;
        }
        // Until the page is drawn.
        for (let waited = 0; waited < 600 && historyNow.current.first === before; waited++)
          await frame();
        await frame();
        if (seek.current !== token) return;
        recount.current();
        setSeeking(++pages);
        const all = found.current;
        const at = anchor
          ? all.findIndex((item) => item.block === anchor.block && item.at === anchor.at)
          : all.length;
        if (at > 0) return select(at - 1, true);
        if (at < 0 && all.length) return select(0, true);
      }
    } finally {
      if (seek.current === token) stopSeeking();
    }
  };

  const move = (step: number) => {
    if (seek.current) return;
    const all = found.current;
    setEnding(null);
    const earlier = historyNow.current.hasEarlier && pattern;
    if (earlier && (!all.length || (step < 0 && active.current === 0))) {
      void seekEarlier();
      return;
    }
    if (all.length) select((active.current + step + all.length) % all.length, true);
  };

  useEffect(() => {
    const content = root.current;
    stopSeeking();
    setEnding(null);
    const clear = () => {
      found.current = [];
      CSS.highlights.delete(highlights + '-matches');
      CSS.highlights.delete(highlights + '-current');
    };
    if (!content || !pattern) {
      clear();
      known.current = null;
      setResult({ index: 0, count: 0 });
      return;
    }
    const selector = scopeSelector(scope);
    // Each marked piece's matches, searched again only when its text changes: a reply that streams in is searched
    // alone, not the whole conversation with it.
    let blocks = new Map<Element, BlockMatch[]>();
    const changed = new Set<Element>();
    let navigate = true;
    let pending = 0;
    const compute = () => {
      const all: Found[] = [];
      const next = new Map<Element, BlockMatch[]>();
      for (const block of selector ? content.querySelectorAll(selector) : []) {
        const matches =
          (!changed.has(block) && blocks.get(block)) || blockMatches(block as HTMLElement, pattern);
        next.set(block, matches);
        for (const match of matches) if (all.length < MATCH_LIMIT) all.push({ ...match, block });
      }
      blocks = next;
      changed.clear();
      found.current = all;
      const highlight = new Highlight();
      for (const match of all) highlight.add(match.range);
      CSS.highlights.set(highlights + '-matches', highlight);
      if (navigate) {
        if (all.length && scroll.current) navigate = false;
        select(all.length && scroll.current ? nearest(all, scroll.current) : 0, true);
        return;
      }
      const was = known.current;
      let index = was
        ? all.findIndex((item) => item.block === was.block && item.at === was.at)
        : -1;
      if (index < 0 && was)
        index = all.findIndex((item) => item.block === was.block && item.at >= was.at);
      select(index < 0 ? active.current : index, false);
    };
    const refresh = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(compute);
    };
    recount.current = () => {
      cancelAnimationFrame(pending);
      compute();
    };
    refresh();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const node = record.target;
        const element = node instanceof Element ? node : node.parentElement;
        const block = element?.closest('[data-search-content]');
        if (block) changed.add(block);
      }
      refresh();
    });
    observer.observe(content, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(pending);
      recount.current = () => {};
      // A find closed, or changed, stops looking back.
      seek.current = null;
      clear();
    };
  }, [pattern, scope.join(), root, highlights]);

  const toggle = (option: keyof FindOptions) =>
    setOptions({ ...options, [option]: !options[option] });
  const changedScope =
    scope.length !== defaultScope.length || defaultScope.some((kind) => !scope.includes(kind));
  const plus = result.count >= MATCH_LIMIT || (history.hasEarlier && result.count > 0) ? '+' : '';
  const offerEarlier =
    seeking === null &&
    !!pattern &&
    history.hasEarlier &&
    (result.count === 0 || result.index === 1);
  return (
    <>
      <div
        className="conversation-find"
        role="search"
        aria-label={t('session:find.label')}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            if (seek.current) stopSeeking();
            else close();
            return;
          }
          const shortcut = toggles.find(
            (item) =>
              event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey &&
              `Alt+${event.code}` === item.key,
          );
          if (shortcut) {
            event.preventDefault();
            toggle(shortcut.option);
            return;
          }
          if ((event.key === 'Enter' && event.target === input.current) || event.key === 'F3') {
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          }
        }}
      >
        <div className="find-row">
          <div className={`find-box${error ? ' invalid' : ''}`}>
            <Search className="find-icon" aria-hidden="true" />
            <input
              ref={input}
              aria-label={t('session:find.query')}
              aria-invalid={!!error}
              value={query}
              placeholder={t('session:find.query')}
              spellCheck={false}
              onChange={(event) => change(event.target.value)}
            />
            <span className="find-toggles">
              {toggles.map(({ option, key, Icon }) => (
                <IconButton
                  key={option}
                  className="find-toggle"
                  title={t(toggleLabels[option], { key: show(t, key) })}
                  aria-pressed={options[option]}
                  onClick={() => {
                    toggle(option);
                    // Back to the words: Enter goes on to the next match, not the toggle again.
                    input.current?.focus();
                  }}
                >
                  <Icon />
                </IconButton>
              ))}
            </span>
          </div>
          <IconButton
            className={`find-scope${changedScope ? ' changed' : ''}`}
            title={changedScope ? t('session:find.scopeChanged') : t('session:find.scope')}
            aria-haspopup="menu"
            aria-expanded={!!menu}
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              setMenu(menu ? null : { x: box.left, y: box.bottom + 4 });
            }}
          >
            <ListFilter />
          </IconButton>
          <span className="find-status">
            {query && (
              <span
                className={`find-count${error || (pattern && !result.count && !history.hasEarlier) ? ' none' : ''}`}
                role="status"
                title={
                  error ??
                  (history.hasEarlier && result.count
                    ? t('session:find.partial', { count: result.count })
                    : undefined)
                }
              >
                {error ? t('session:find.invalid') : `${result.index} / ${result.count}${plus}`}
              </span>
            )}
            {seeking !== null ? (
              <span className="find-note" role="status">
                <LoaderCircle className="spinning" />
                {seeking
                  ? t('session:find.seeking', { count: seeking })
                  : t('session:find.seekingStart')}
                <IconButton
                  className="find-stop"
                  title={t('session:find.stopSeeking')}
                  onClick={stopSeeking}
                >
                  <X />
                </IconButton>
              </span>
            ) : (
              ending && (
                <span className={`find-note ${ending}`} role="status">
                  {ending === 'reached' && <Check />}
                  {t(`session:find.${ending}`)}
                </span>
              )
            )}
            {offerEarlier && (
              <button
                type="button"
                className="find-earlier"
                title={t('session:find.earlierHint')}
                onClick={() => void seekEarlier()}
              >
                <ArrowUpToLine />
                {t('session:find.earlier')}
              </button>
            )}
            <HelpLink article="conversation#find" subject={t('session:find.label')} />
          </span>
          <span className="find-nav">
            <IconButton
              title={t('session:find.previous')}
              disabled={!result.count && !offerEarlier}
              onClick={() => move(-1)}
            >
              <ArrowUp />
            </IconButton>
            <IconButton
              title={t('session:find.next')}
              disabled={!result.count && !offerEarlier}
              onClick={() => move(1)}
            >
              <ArrowDown />
            </IconButton>
            <IconButton title={t('session:find.close')} onClick={close}>
              <X />
            </IconButton>
          </span>
        </div>
      </div>
      {menu && (
        <Menu
          label={t('session:find.scope')}
          heading={t('session:find.scope')}
          {...menu}
          onClose={() => {
            setMenu(null);
            input.current?.focus();
          }}
          items={[
            ...findKinds.map((kind) => {
              const Icon = kindIcons[kind];
              const on = scope.includes(kind);
              return {
                id: kind,
                label: t(`session:find.kind.${kind}`),
                detail: kind === 'assistant' ? t('session:find.kind.assistantDetail') : undefined,
                icon: <Icon />,
                checked: on,
                multiple: true,
                // Something is always searched.
                disabled: on && scope.length === 1,
                run: () =>
                  setScope(
                    on
                      ? scope.filter((item) => item !== kind)
                      : findKinds.filter((item) => item === kind || scope.includes(item)),
                  ),
              };
            }),
            {
              label: t('session:find.onlyConversation'),
              separated: true,
              disabled: !changedScope,
              run: () => setScope([...defaultScope]),
            },
            {
              label: t('session:find.everything'),
              disabled: scope.length === findKinds.length,
              run: () => setScope([...findKinds]),
            },
          ]}
        />
      )}
    </>
  );
}

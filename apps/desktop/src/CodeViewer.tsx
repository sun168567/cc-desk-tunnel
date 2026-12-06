import { useCallback, useEffect, useRef } from 'react';
import { defaultKeymap } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language';
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  SearchQuery,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search';
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import {
  Decoration,
  drawSelection,
  EditorView,
  getDialog,
  GutterMarker,
  gutterLineClass,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import type { DecorationSet, Panel, ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { useT } from './i18n.ts';
import type { T } from './i18n.ts';
import { codeLanguageOf } from './fileViewer.ts';
import type { CodeLanguage } from './fileViewer.ts';

// Each grammar loads only when a file of its kind is first shown, and is kept in memory for the rest of the session.
const grammarCache = new Map<CodeLanguage, Promise<Extension>>();

function loadLanguage(language: CodeLanguage): Promise<Extension> {
  const cached = grammarCache.get(language);
  if (cached) return cached;
  const loading = (async (): Promise<Extension> => {
    switch (language) {
      case 'ts': {
        const { javascript } = await import('@codemirror/lang-javascript');
        return javascript({ typescript: true });
      }
      case 'tsx': {
        const { javascript } = await import('@codemirror/lang-javascript');
        return javascript({ typescript: true, jsx: true });
      }
      case 'js': {
        const { javascript } = await import('@codemirror/lang-javascript');
        return javascript();
      }
      case 'jsx': {
        const { javascript } = await import('@codemirror/lang-javascript');
        return javascript({ jsx: true });
      }
      case 'json': {
        const { json } = await import('@codemirror/lang-json');
        return json();
      }
      case 'css': {
        const { css } = await import('@codemirror/lang-css');
        return css();
      }
      case 'scss': {
        const { sass } = await import('@codemirror/lang-sass');
        return sass();
      }
      case 'html': {
        const { html } = await import('@codemirror/lang-html');
        return html();
      }
      case 'xml': {
        const { xml } = await import('@codemirror/lang-xml');
        return xml();
      }
      case 'markdown': {
        const { markdown } = await import('@codemirror/lang-markdown');
        return markdown();
      }
      case 'python': {
        const { python } = await import('@codemirror/lang-python');
        return python();
      }
      case 'go': {
        const { go } = await import('@codemirror/lang-go');
        return go();
      }
      case 'rust': {
        const { rust } = await import('@codemirror/lang-rust');
        return rust();
      }
      case 'java': {
        const { java } = await import('@codemirror/lang-java');
        return java();
      }
      case 'kotlin': {
        const { kotlin } = await import('@codemirror/legacy-modes/mode/clike');
        return StreamLanguage.define(kotlin);
      }
      case 'cpp': {
        const { cpp } = await import('@codemirror/lang-cpp');
        return cpp();
      }
      case 'csharp': {
        const { csharp } = await import('@codemirror/legacy-modes/mode/clike');
        return StreamLanguage.define(csharp);
      }
      case 'sql': {
        const { sql } = await import('@codemirror/lang-sql');
        return sql();
      }
      case 'yaml': {
        const { yaml } = await import('@codemirror/lang-yaml');
        return yaml();
      }
      case 'toml': {
        const { toml } = await import('@codemirror/legacy-modes/mode/toml');
        return StreamLanguage.define(toml);
      }
      case 'shell': {
        const { shell } = await import('@codemirror/legacy-modes/mode/shell');
        return StreamLanguage.define(shell);
      }
      case 'powershell': {
        const { powerShell } = await import('@codemirror/legacy-modes/mode/powershell');
        return StreamLanguage.define(powerShell);
      }
      case 'dockerfile': {
        const { dockerFile } = await import('@codemirror/legacy-modes/mode/dockerfile');
        return StreamLanguage.define(dockerFile);
      }
      case 'ini': {
        const { properties } = await import('@codemirror/legacy-modes/mode/properties');
        return StreamLanguage.define(properties);
      }
    }
  })();
  grammarCache.set(language, loading);
  return loading;
}

// Syntax colors use CSS `light-dark(...)` so switching `:root[data-theme]` updates every token without reconfiguring
// the editor.
const syntaxStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.moduleKeyword,
      tags.modifier,
    ],
    color: 'light-dark(#af2568, #df85b5)',
  },
  {
    tag: [tags.definitionKeyword, tags.self, tags.null],
    color: 'light-dark(#9a2f74, #d291e4)',
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName],
    color: 'light-dark(#5b3ec8, #82aaff)',
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace, tags.macroName],
    color: 'light-dark(#945800, #e5c07b)',
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.character],
    color: 'light-dark(#1b7738, #8ec77d)',
  },
  {
    tag: [tags.regexp, tags.escape],
    color: 'light-dark(#b3471e, #eb996e)',
  },
  {
    tag: [tags.number, tags.integer, tags.float, tags.bool, tags.atom],
    color: 'light-dark(#1558bc, #79b8ff)',
  },
  {
    tag: [tags.propertyName, tags.attributeName],
    color: 'light-dark(#1d568f, #8cc8f0)',
  },
  {
    tag: [tags.tagName],
    color: 'light-dark(#16683b, #7ee787)',
  },
  {
    tag: [tags.variableName, tags.definition(tags.variableName)],
    color: 'var(--text)',
  },
  {
    tag: [tags.constant(tags.variableName)],
    color: 'light-dark(#0f5499, #79c0ff)',
  },
  {
    tag: [
      tags.operator,
      tags.punctuation,
      tags.separator,
      tags.brace,
      tags.squareBracket,
      tags.paren,
    ],
    color: 'var(--text-2)',
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: 'var(--muted)',
    fontStyle: 'italic',
  },
  {
    tag: [tags.heading],
    color: 'var(--accent-strong)',
    fontWeight: '600',
  },
  {
    tag: [tags.emphasis],
    fontStyle: 'italic',
  },
  {
    tag: [tags.strong],
    fontWeight: '600',
  },
  {
    tag: [tags.link, tags.url],
    color: 'var(--accent)',
    textDecoration: 'underline',
  },
  {
    tag: [tags.meta, tags.processingInstruction],
    color: 'var(--muted)',
  },
]);

const viewerTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    fontSize: '12.5px',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.6',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '8px 0 24px',
    caretColor: 'var(--accent)',
  },
  '.cm-line': {
    padding: '0 16px 0 6px',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '1.5px',
  },
  '&:not(.cm-focused) .cm-cursor': {
    display: 'none',
  },
  '.cm-selectionBackground': {
    backgroundColor: 'var(--selection) !important',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-content ::selection': {
    backgroundColor: 'var(--selection)',
    color: 'var(--selection-text)',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--hover) 45%, transparent)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--surface)',
    color: 'var(--faint)',
    borderRight: 'none',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '40px',
    padding: '0 6px 0 10px',
    textAlign: 'right',
    fontSize: '11.5px',
  },
  '.cm-foldGutter .cm-gutterElement': {
    width: '16px',
    padding: '0 2px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--faint)',
    cursor: 'pointer',
  },
  '.cm-foldGutter .cm-gutterElement:hover': {
    color: 'var(--text)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--text-2)',
  },
  '.cm-foldPlaceholder': {
    margin: '0 4px',
    padding: '0 6px',
    border: '1px solid var(--line)',
    borderRadius: '4px',
    backgroundColor: 'var(--surface-2)',
    color: 'var(--muted)',
    fontSize: '11px',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 50%, transparent)',
    borderRadius: '2px',
  },
  // Semi-transparent search highlight keeps inner syntax token colors legible in both light and dark themes.
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 28%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 48%, transparent)',
    outline: '1px solid var(--warn)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
    borderRadius: '2px',
  },
  '.cm-panels': {
    backgroundColor: 'var(--side)',
    color: 'var(--text)',
    zIndex: '3',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--line-soft)',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--line-soft)',
  },
  '.cm-gotoLine, .cm-dialog.cm-goto-line': {
    display: 'flex',
    alignItems: 'center',
    padding: '6px 34px 6px 10px',
    backgroundColor: 'var(--side)',
    color: 'var(--text)',
  },
});

type TargetRange = { fromLine: number; toLine: number } | null;

const setTargetRange = StateEffect.define<TargetRange>();
const relabelSearchEffect = StateEffect.define<T>();

const targetGutterMarker = new (class extends GutterMarker {
  elementClass = 'file-gutter-target';
})();

const targetRangeField = StateField.define<{
  range: TargetRange;
  lines: DecorationSet;
  gutter: ReturnType<RangeSetBuilder<GutterMarker>['finish']>;
}>({
  create() {
    return {
      range: null,
      lines: Decoration.none,
      gutter: new RangeSetBuilder<GutterMarker>().finish(),
    };
  },
  update(value, transaction) {
    let range = value.range;
    let changed = transaction.docChanged;
    for (const effect of transaction.effects) {
      if (effect.is(setTargetRange)) {
        range = effect.value;
        changed = true;
      }
    }
    if (!changed) return value;
    const lineBuilder = new RangeSetBuilder<Decoration>();
    const gutterBuilder = new RangeSetBuilder<GutterMarker>();
    if (range && transaction.state.doc.lines > 0) {
      const first = Math.max(1, Math.min(range.fromLine, transaction.state.doc.lines));
      const last = Math.max(first, Math.min(range.toLine, transaction.state.doc.lines));
      for (let number = first; number <= last; number++) {
        const line = transaction.state.doc.line(number);
        const classes = [
          'file-line-target',
          number === first ? 'file-line-target-start' : '',
          number === last ? 'file-line-target-end' : '',
        ]
          .filter(Boolean)
          .join(' ');
        lineBuilder.add(line.from, line.from, Decoration.line({ class: classes }));
        gutterBuilder.add(line.from, line.from, targetGutterMarker);
      }
    }
    return { range, lines: lineBuilder.finish(), gutter: gutterBuilder.finish() };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (state) => state.lines),
    gutterLineClass.from(field, (state) => state.gutter),
  ],
});

function foldMarker(open: boolean): HTMLElement {
  const span = document.createElement('span');
  span.className = `cm-fold-chevron ${open ? 'open' : 'closed'}`;
  span.innerHTML = open
    ? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>'
    : '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>';
  return span;
}

const MAX_MATCH_COUNT = 10000;

function countSearchMatches(state: EditorState, query: SearchQuery) {
  if (!query.search || !query.valid) return { index: 0, count: 0, capped: false };
  const cursor = query.getCursor(state.doc);
  const head = state.selection.main.from;
  const to = state.selection.main.to;
  let count = 0;
  let index = 0;
  let capped = false;
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    if (count >= MAX_MATCH_COUNT) {
      capped = true;
      break;
    }
    count++;
    if (step.value.from === head && step.value.to === to) index = count;
    else if (!index && step.value.from >= head) index = count;
  }
  if (count > 0 && !index) index = 1;
  return { index, count, capped };
}

function phrasesFor(t: T): Extension {
  return EditorState.phrases.of({
    'Go to line': t('files:goto.open'),
    go: t('files:goto.go'),
    close: t('common:close'),
  });
}

// Builds a theme-native search bar inside CodeMirror's panel slot so SearchQuery highlighting, F3/Shift+F3 and
// selection seeding all come from @codemirror/search while labels update dynamically on language switches.
function createFileSearchPanel(
  getT: () => T,
  shouldAutoFocus: () => boolean,
): (view: EditorView) => Panel {
  return (view: EditorView): Panel => {
    const dom = document.createElement('div');
    dom.className = 'cm-file-search';
    dom.setAttribute('role', 'search');

    const inputWrap = document.createElement('div');
    inputWrap.className = 'cm-file-search-box';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cm-file-search-input';
    input.setAttribute('main-field', 'true');

    const toggles = document.createElement('div');
    toggles.className = 'cm-file-search-toggles';

    const makeToggle = (text: string, onClick: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cm-search-toggle';
      button.textContent = text;
      button.addEventListener('click', onClick);
      return button;
    };

    const selectIncrementalMatch = (query: SearchQuery) => {
      if (!query.search || !query.valid) return;
      const from = view.state.selection.main.from;
      let step = query.getCursor(view.state.doc, from).next();
      if (step.done && from > 0) step = query.getCursor(view.state.doc, 0).next();
      if (!step.done) {
        view.dispatch({
          selection: { anchor: step.value.from, head: step.value.to },
          effects: EditorView.scrollIntoView(step.value.from, { y: 'center' }),
        });
      }
    };

    let typing = false;

    const applyQuery = (
      patch: Partial<ConstructorParameters<typeof SearchQuery>[0]>,
      jump = true,
    ) => {
      const now = getSearchQuery(view.state);
      const next = new SearchQuery({
        search: patch.search ?? now.search,
        caseSensitive: patch.caseSensitive ?? now.caseSensitive,
        wholeWord: patch.wholeWord ?? now.wholeWord,
        regexp: patch.regexp ?? now.regexp,
      });
      view.dispatch({ effects: setSearchQuery.of(next) });
      if (jump) selectIncrementalMatch(next);
    };

    const caseBtn = makeToggle('Aa', () =>
      applyQuery({ caseSensitive: !getSearchQuery(view.state).caseSensitive }),
    );
    const wordBtn = makeToggle('ab', () =>
      applyQuery({ wholeWord: !getSearchQuery(view.state).wholeWord }),
    );
    const regexBtn = makeToggle('.*', () =>
      applyQuery({ regexp: !getSearchQuery(view.state).regexp }),
    );
    toggles.append(caseBtn, wordBtn, regexBtn);
    inputWrap.append(input, toggles);

    const countSpan = document.createElement('span');
    countSpan.className = 'cm-file-search-count';
    countSpan.setAttribute('role', 'status');

    const makeNav = (svgPath: string, run: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'icon-button cm-search-nav';
      button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>`;
      button.addEventListener('click', run);
      return button;
    };

    const prevBtn = makeNav('<path d="m18 15-6-6-6 6"/>', () => {
      findPrevious(view);
    });
    const nextBtn = makeNav('<path d="m6 9 6 6 6-6"/>', () => {
      findNext(view);
    });
    const closeBtn = makeNav('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', () => {
      closeSearchPanel(view);
      view.focus();
    });

    const setTitle = (element: HTMLElement, label: string) => {
      element.title = label;
      element.setAttribute('aria-label', label);
    };

    const applyLabels = (t: T) => {
      dom.setAttribute('aria-label', t('files:find.label'));
      input.placeholder = t('files:find.placeholder');
      input.setAttribute('aria-label', t('files:find.placeholder'));
      setTitle(caseBtn, t('files:find.matchCase'));
      setTitle(wordBtn, t('files:find.wholeWord'));
      setTitle(regexBtn, t('files:find.regexp'));
      setTitle(prevBtn, t('files:find.previous'));
      setTitle(nextBtn, t('files:find.next'));
      setTitle(closeBtn, t('files:find.close'));
    };

    input.addEventListener('input', () => {
      typing = true;
      try {
        applyQuery({ search: input.value }, true);
      } finally {
        typing = false;
      }
    });
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) findPrevious(view);
        else findNext(view);
        input.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeSearchPanel(view);
        view.focus();
      }
    });

    const sync = (state: EditorState) => {
      const query = getSearchQuery(state);
      if (!typing && input.value !== query.search) {
        input.value = query.search;
      }
      caseBtn.setAttribute('aria-pressed', String(query.caseSensitive));
      wordBtn.setAttribute('aria-pressed', String(query.wholeWord));
      regexBtn.setAttribute('aria-pressed', String(query.regexp));
      const { index, count, capped } = countSearchMatches(state, query);
      countSpan.textContent = query.search
        ? `${index} / ${capped ? `${MAX_MATCH_COUNT}+` : count}`
        : '0 / 0';
      countSpan.classList.toggle('no-match', !!query.search && count === 0);
      prevBtn.disabled = count === 0;
      nextBtn.disabled = count === 0;
    };

    dom.append(inputWrap, countSpan, prevBtn, nextBtn, closeBtn);
    applyLabels(getT());
    sync(view.state);

    return {
      dom,
      top: true,
      mount() {
        applyLabels(getT());
        sync(view.state);
        if (shouldAutoFocus()) {
          input.focus();
          input.select();
        }
      },
      update(update: ViewUpdate) {
        for (const tr of update.transactions) {
          for (const effect of tr.effects) {
            if (effect.is(relabelSearchEffect)) applyLabels(effect.value);
          }
        }
        // Avoids rescanning the document on scroll or viewport-only updates.
        if (
          update.docChanged ||
          update.selectionSet ||
          !getSearchQuery(update.state).eq(getSearchQuery(update.startState))
        ) {
          sync(update.state);
        }
      },
    };
  };
}

type CachedTabState = {
  state: EditorState;
  scrollTop: number;
  scrollLeft: number;
};

export default function CodeViewer({
  tabKey,
  openTabKeys,
  path,
  text,
  wordWrap,
  line,
  endLine,
  lineAt,
  findOpen,
  findFocusAt,
  gotoSignal,
  onFindOpenChange,
  onClearTargetLine,
}: {
  tabKey: string;
  openTabKeys: readonly string[];
  path: string;
  text: string;
  wordWrap: boolean;
  line?: number;
  endLine?: number;
  lineAt?: number;
  findOpen: boolean;
  findFocusAt: number;
  gotoSignal: number;
  onFindOpenChange?: (open: boolean) => void;
  onClearTargetLine?: () => void;
}) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const activeTabKeyRef = useRef<string | null>(null);
  const tabCacheRef = useRef(new Map<string, CachedTabState>());
  const appliedLineSigRef = useRef(new Map<string, string>());

  const languageCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const phrasesCompartment = useRef(new Compartment());

  const tRef = useRef(t);
  const wordWrapRef = useRef(wordWrap);
  const findOpenRef = useRef(findOpen);
  const sharedQueryRef = useRef<SearchQuery | null>(null);
  const suppressSearchCallbackRef = useRef(false);
  const autoFocusSearchRef = useRef(true);
  const onFindOpenChangeRef = useRef(onFindOpenChange);
  const onClearTargetLineRef = useRef(onClearTargetLine);

  useEffect(() => {
    tRef.current = t;
    wordWrapRef.current = wordWrap;
    findOpenRef.current = findOpen;
    onFindOpenChangeRef.current = onFindOpenChange;
    onClearTargetLineRef.current = onClearTargetLine;
  });

  const buildEditorState = useCallback(
    (docText: string, languageExt: Extension = []) =>
      EditorState.create({
        doc: docText,
        extensions: [
          EditorState.readOnly.of(true),
          EditorView.contentAttributes.of({ 'aria-readonly': 'true' }),
          lineNumbers(),
          foldGutter({ markerDOM: foldMarker }),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          bracketMatching(),
          highlightSelectionMatches(),
          syntaxHighlighting(syntaxStyle),
          viewerTheme,
          targetRangeField,
          phrasesCompartment.current.of(phrasesFor(tRef.current)),
          search({
            top: true,
            createPanel: createFileSearchPanel(
              () => tRef.current,
              () => autoFocusSearchRef.current,
            ),
          }),
          keymap.of([
            ...searchKeymap,
            {
              key: 'Escape',
              run: (view) => {
                const activeRange = view.state.field(targetRangeField, false)?.range;
                if (!activeRange) return false;
                view.dispatch({ effects: setTargetRange.of(null) });
                onClearTargetLineRef.current?.();
                return true;
              },
            },
            ...foldKeymap,
            ...defaultKeymap,
          ]),
          EditorView.domEventHandlers({
            mousedown: (event, view) => {
              const activeRange = view.state.field(targetRangeField, false)?.range;
              if (!activeRange) return false;
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos === null) return false;
              const clickedLine = view.state.doc.lineAt(pos).number;
              if (clickedLine < activeRange.fromLine || clickedLine > activeRange.toLine) {
                view.dispatch({ effects: setTargetRange.of(null) });
                onClearTargetLineRef.current?.();
              }
              return false;
            },
          }),
          EditorView.updateListener.of((update) => {
            const query = getSearchQuery(update.state);
            if (!query.eq(getSearchQuery(update.startState))) {
              sharedQueryRef.current = query;
            }
            if (suppressSearchCallbackRef.current) return;
            const isOpen = searchPanelOpen(update.state);
            const wasOpen = searchPanelOpen(update.startState);
            if (isOpen !== wasOpen) {
              onFindOpenChangeRef.current?.(isOpen);
            }
          }),
          languageCompartment.current.of(languageExt),
          wrapCompartment.current.of(wordWrapRef.current ? EditorView.lineWrapping : []),
        ],
      }),
    [],
  );

  // Creates the single EditorView host; unmounting does not close `findOpen` so switching across tab kinds preserves it.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({ state: buildEditorState(''), parent: host });
    viewRef.current = view;
    return () => {
      if (activeTabKeyRef.current !== null && !getDialog(view, 'cm-goto-line')) {
        tabCacheRef.current.set(activeTabKeyRef.current, {
          state: view.state,
          scrollTop: view.scrollDOM.scrollTop,
          scrollLeft: view.scrollDOM.scrollLeft,
        });
      }
      viewRef.current = null;
      activeTabKeyRef.current = null;
      view.destroy();
    };
  }, [buildEditorState]);

  // Swaps per-tab EditorState + scroll positions on tab switches, and updates the document when re-read from disk.
  useEffect(() => {
    const host = hostRef.current;
    let view = viewRef.current;
    if (!host || !view) return;

    if (activeTabKeyRef.current !== tabKey) {
      const prevKey = activeTabKeyRef.current;
      const hadGotoDialog = Boolean(getDialog(view, 'cm-goto-line'));
      if (prevKey !== null) {
        const scrollTop = view.scrollDOM.scrollTop;
        const scrollLeft = view.scrollDOM.scrollLeft;
        if (hadGotoDialog) {
          // Drops the open dialog field from the cached snapshot so switching back starts with the dialog closed.
          const clean = buildEditorState(view.state.doc.toString());
          const prevRange = view.state.field(targetRangeField, false)?.range ?? null;
          const prevQuery = getSearchQuery(view.state);
          const patched = clean.update({
            selection: view.state.selection,
            effects: [setTargetRange.of(prevRange), setSearchQuery.of(prevQuery)],
          }).state;
          tabCacheRef.current.set(prevKey, { state: patched, scrollTop, scrollLeft });
        } else {
          tabCacheRef.current.set(prevKey, { state: view.state, scrollTop, scrollLeft });
        }
      }

      activeTabKeyRef.current = tabKey;
      const cached = tabCacheRef.current.get(tabKey);
      let incomingState = cached ? cached.state : buildEditorState(text);
      if (incomingState.doc.toString() !== text) {
        const currentDoc = incomingState.doc.toString();
        const clampedAnchor = Math.min(incomingState.selection.main.anchor, text.length);
        incomingState = incomingState.update({
          changes: { from: 0, to: currentDoc.length, insert: text },
          selection: { anchor: clampedAnchor },
        }).state;
      }

      suppressSearchCallbackRef.current = true;
      autoFocusSearchRef.current = false;
      try {
        if (hadGotoDialog) {
          view.destroy();
          view = new EditorView({ state: incomingState, parent: host });
          viewRef.current = view;
        } else {
          view.setState(incomingState);
        }
        view.dispatch({
          effects: [
            wrapCompartment.current.reconfigure(wordWrapRef.current ? EditorView.lineWrapping : []),
            phrasesCompartment.current.reconfigure(phrasesFor(tRef.current)),
            ...(sharedQueryRef.current ? [setSearchQuery.of(sharedQueryRef.current)] : []),
          ],
        });
        if (findOpenRef.current && !searchPanelOpen(view.state)) {
          openSearchPanel(view);
        } else if (!findOpenRef.current && searchPanelOpen(view.state)) {
          closeSearchPanel(view);
        }
      } finally {
        autoFocusSearchRef.current = true;
        suppressSearchCallbackRef.current = false;
      }

      const targetScrollTop = cached?.scrollTop ?? 0;
      const targetScrollLeft = cached?.scrollLeft ?? 0;
      view.scrollDOM.scrollTop = targetScrollTop;
      view.scrollDOM.scrollLeft = targetScrollLeft;
      return;
    }

    const current = view.state.doc.toString();
    if (current !== text) {
      const clampedAnchor = Math.min(view.state.selection.main.anchor, text.length);
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
        selection: { anchor: clampedAnchor },
      });
    }
  }, [buildEditorState, tabKey, text]);

  // Releases cached EditorStates when tabs close.
  useEffect(() => {
    const keep = new Set(openTabKeys);
    for (const key of tabCacheRef.current.keys()) {
      if (!keep.has(key)) tabCacheRef.current.delete(key);
    }
    for (const key of appliedLineSigRef.current.keys()) {
      if (!keep.has(key)) appliedLineSigRef.current.delete(key);
    }
  }, [openTabKeys]);

  // Loads the language grammar chunk dynamically based on file path.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const language = codeLanguageOf(path);
    if (!language) {
      view.dispatch({ effects: languageCompartment.current.reconfigure([]) });
      return;
    }
    let active = true;
    void loadLanguage(language).then((extension) => {
      if (active && viewRef.current === view) {
        view.dispatch({ effects: languageCompartment.current.reconfigure(extension) });
      }
    });
    return () => {
      active = false;
    };
  }, [tabKey, path]);

  // Toggles soft line wrapping without resetting scroll or search state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  // Updates Go-to-line phrases and mounted search panel labels immediately when the UI language changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [phrasesCompartment.current.reconfigure(phrasesFor(t)), relabelSearchEffect.of(t)],
    });
  }, [t]);

  // Highlights the target line or line range, scrolling only when a new target request arrives rather than on tab switch.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!line || view.state.doc.lines === 0) {
      appliedLineSigRef.current.delete(tabKey);
      if (view.state.field(targetRangeField, false)?.range) {
        view.dispatch({ effects: setTargetRange.of(null) });
      }
      return;
    }
    const fromLine = Math.max(1, Math.min(line, view.state.doc.lines));
    const toLine = Math.max(fromLine, Math.min(endLine ?? line, view.state.doc.lines));
    const sig = `${line}:${endLine ?? ''}:${lineAt ?? ''}`;
    const alreadyScrolled = appliedLineSigRef.current.get(tabKey) === sig;

    if (alreadyScrolled) {
      const existing = view.state.field(targetRangeField, false)?.range;
      if (!existing || existing.fromLine !== fromLine || existing.toLine !== toLine) {
        view.dispatch({ effects: setTargetRange.of({ fromLine, toLine }) });
      }
      return;
    }

    appliedLineSigRef.current.set(tabKey, sig);
    const centerLine = Math.min(
      toLine,
      Math.floor((fromLine + Math.min(toLine, fromLine + 8)) / 2),
    );
    const targetPos = view.state.doc.line(fromLine).from;
    const centerPos = view.state.doc.line(centerLine).from;

    view.dispatch({
      selection: { anchor: targetPos },
      effects: [
        setTargetRange.of({ fromLine, toLine }),
        EditorView.scrollIntoView(centerPos, { y: 'center' }),
      ],
    });
    const frame = requestAnimationFrame(() => {
      if (
        viewRef.current !== view ||
        activeTabKeyRef.current !== tabKey ||
        view.state.doc.lines === 0
      )
        return;
      const safeLine = Math.min(centerLine, view.state.doc.lines);
      view.dispatch({
        effects: EditorView.scrollIntoView(view.state.doc.line(safeLine).from, { y: 'center' }),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [tabKey, text, line, endLine, lineAt]);

  // Keeps CodeMirror's search panel synced with the header toggle and seeds selected text on repeated Ctrl/Cmd+F.
  const prevFindFocusAt = useRef(0);
  useEffect(() => {
    const view = viewRef.current;
    const focusRequested = findFocusAt !== prevFindFocusAt.current;
    prevFindFocusAt.current = findFocusAt;
    if (!view) return;
    if (findOpen) {
      if (focusRequested) {
        const sel = view.state.selection.main;
        if (!sel.empty && sel.to - sel.from <= 100) {
          const selectedText = view.state.sliceDoc(sel.from, sel.to);
          if (selectedText && !selectedText.includes('\n')) {
            const now = getSearchQuery(view.state);
            const seeded = new SearchQuery({
              search: selectedText,
              caseSensitive: now.caseSensitive,
              wholeWord: now.wholeWord,
              regexp: now.regexp,
            });
            if (seeded.valid) view.dispatch({ effects: setSearchQuery.of(seeded) });
          }
        }
      }
      if (!searchPanelOpen(view.state)) openSearchPanel(view);
      if (focusRequested) {
        const input = view.dom.querySelector<HTMLInputElement>('.cm-file-search-input');
        input?.focus();
        input?.select();
      }
    } else if (searchPanelOpen(view.state)) {
      closeSearchPanel(view);
    }
  }, [findOpen, findFocusAt]);

  // Opens CodeMirror's built-in Go-to-line dialog when requested from the file header menu.
  const prevGotoSignal = useRef(gotoSignal);
  useEffect(() => {
    if (gotoSignal === prevGotoSignal.current) return;
    prevGotoSignal.current = gotoSignal;
    if (viewRef.current) gotoLine(viewRef.current);
  }, [gotoSignal]);

  return (
    <div className="file-code-wrap">
      <div className="file-code" ref={hostRef} />
    </div>
  );
}

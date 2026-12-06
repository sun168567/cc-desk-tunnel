import { useEffect, useRef, useState } from 'react';
import { defaultKeymap } from '@codemirror/commands';
import {
  bracketMatching,
  foldEffect,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  unfoldEffect,
} from '@codemirror/language';
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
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
  GutterMarker,
  gutterLineClass,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import type { DecorationSet, Panel, ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { CornerDownLeft, X } from 'lucide-react';
import { useT } from './i18n.ts';
import type { T } from './i18n.ts';
import { codeLanguageOf } from './fileViewer.ts';
import type { CodeLanguage } from './fileViewer.ts';
import { parseLineRange } from './links.ts';
import { IconButton } from './ui.tsx';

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
    fontFamily: "Consolas, 'Cascadia Mono', 'Cascadia Code', ui-monospace, monospace",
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
    backgroundColor: 'color-mix(in srgb, var(--hover) 55%, transparent)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--surface)',
    color: 'var(--faint)',
    borderRight: '1px solid var(--line-soft)',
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
    backgroundColor: 'color-mix(in srgb, var(--hover) 55%, transparent)',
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
  '.cm-searchMatch': {
    backgroundColor: 'var(--match)',
    color: 'var(--match-text)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--match-current)',
    color: 'var(--match-text)',
    outline: '1px solid light-dark(#d4822a, #e09b3d)',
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
});

type TargetRange = { fromLine: number; toLine: number } | null;

const setTargetRange = StateEffect.define<TargetRange>();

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

function countSearchMatches(state: EditorState, query: SearchQuery) {
  if (!query.search || !query.valid) return { index: 0, count: 0 };
  const cursor = query.getCursor(state.doc);
  const head = state.selection.main.from;
  const to = state.selection.main.to;
  let count = 0;
  let index = 0;
  for (let step = cursor.next(); !step.done && count < 10000; step = cursor.next()) {
    count++;
    if (step.value.from === head && step.value.to === to) index = count;
    else if (!index && step.value.from >= head) index = count;
  }
  if (count > 0 && !index) index = 1;
  return { index, count };
}

// Builds a theme-native search bar inside CodeMirror's panel slot so SearchQuery highlighting, F3/Shift+F3 and
// selection seeding all come from @codemirror/search while the DOM matches our own UI.
function createFileSearchPanel(t: T): (view: EditorView) => Panel {
  return (view: EditorView): Panel => {
    const dom = document.createElement('div');
    dom.className = 'cm-file-search';
    dom.setAttribute('role', 'search');
    dom.setAttribute('aria-label', t('files:find.label'));

    const inputWrap = document.createElement('div');
    inputWrap.className = 'cm-file-search-box';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cm-file-search-input';
    input.placeholder = t('files:find.placeholder');
    input.setAttribute('aria-label', t('files:find.placeholder'));
    input.setAttribute('main-field', 'true');

    const toggles = document.createElement('div');
    toggles.className = 'cm-file-search-toggles';

    const makeToggle = (text: string, label: string, onClick: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cm-search-toggle';
      button.textContent = text;
      button.title = label;
      button.setAttribute('aria-label', label);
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

    const caseBtn = makeToggle('Aa', t('files:find.matchCase'), () =>
      applyQuery({ caseSensitive: !getSearchQuery(view.state).caseSensitive }),
    );
    const wordBtn = makeToggle('ab', t('files:find.wholeWord'), () =>
      applyQuery({ wholeWord: !getSearchQuery(view.state).wholeWord }),
    );
    const regexBtn = makeToggle('.*', t('files:find.regexp'), () =>
      applyQuery({ regexp: !getSearchQuery(view.state).regexp }),
    );
    toggles.append(caseBtn, wordBtn, regexBtn);
    inputWrap.append(input, toggles);

    const countSpan = document.createElement('span');
    countSpan.className = 'cm-file-search-count';
    countSpan.setAttribute('role', 'status');

    const makeNav = (svgPath: string, label: string, run: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'icon-button cm-search-nav';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>`;
      button.addEventListener('click', run);
      return button;
    };

    const prevBtn = makeNav('<path d="m18 15-6-6-6 6"/>', t('files:find.previous'), () => {
      findPrevious(view);
    });
    const nextBtn = makeNav('<path d="m6 9 6 6 6-6"/>', t('files:find.next'), () => {
      findNext(view);
    });
    const closeBtn = makeNav(
      '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
      t('files:find.close'),
      () => {
        closeSearchPanel(view);
        view.focus();
      },
    );

    input.addEventListener('input', () => {
      applyQuery({ search: input.value }, true);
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
      if (document.activeElement !== input && input.value !== query.search) {
        input.value = query.search;
      }
      caseBtn.setAttribute('aria-pressed', String(query.caseSensitive));
      wordBtn.setAttribute('aria-pressed', String(query.wholeWord));
      regexBtn.setAttribute('aria-pressed', String(query.regexp));
      const { index, count } = countSearchMatches(state, query);
      countSpan.textContent = query.search ? `${index} / ${count}` : '0 / 0';
      countSpan.classList.toggle('no-match', !!query.search && count === 0);
      prevBtn.disabled = count === 0;
      nextBtn.disabled = count === 0;
    };

    dom.append(inputWrap, countSpan, prevBtn, nextBtn, closeBtn);
    sync(view.state);

    return {
      dom,
      top: true,
      mount() {
        sync(view.state);
        input.focus();
        input.select();
      },
      update(update: ViewUpdate) {
        sync(update.state);
      },
    };
  };
}

export default function CodeViewer({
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
  onInteract,
  onSelectRange,
}: {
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
  onInteract?: () => void;
  onSelectRange?: (line: number, endLine?: number) => void;
}) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const interactRef = useRef(onInteract);
  interactRef.current = onInteract;
  const findStateRef = useRef(onFindOpenChange);
  findStateRef.current = onFindOpenChange;

  const [gotoOpen, setGotoOpen] = useState(false);
  const [gotoValue, setGotoValue] = useState('');
  const gotoInputRef = useRef<HTMLInputElement>(null);

  // Creates the single EditorView instance and disposes it when unmounted.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let searchWasOpen = false;
    const state = EditorState.create({
      doc: text,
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
        search({ top: true, createPanel: createFileSearchPanel(t) }),
        keymap.of([
          {
            key: 'Mod-g',
            run: () => {
              interactRef.current?.();
              setGotoOpen(true);
              return true;
            },
          },
          ...searchKeymap,
          ...foldKeymap,
          ...defaultKeymap,
        ]),
        EditorView.domEventHandlers({
          dblclick: () => {
            interactRef.current?.();
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          const isOpen = searchPanelOpen(update.state);
          if (isOpen !== searchWasOpen) {
            searchWasOpen = isOpen;
            findStateRef.current?.(isOpen);
            if (isOpen) interactRef.current?.();
          }
          if (
            update.transactions.some((tr) =>
              tr.effects.some((effect) => effect.is(foldEffect) || effect.is(unfoldEffect)),
            )
          ) {
            interactRef.current?.();
          }
          if (update.selectionSet && !update.state.selection.main.empty) {
            interactRef.current?.();
          }
        }),
        languageCompartment.current.of([]),
        wrapCompartment.current.of(wordWrap ? EditorView.lineWrapping : []),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      findStateRef.current?.(false);
      viewRef.current = null;
      view.destroy();
    };
    // Initial document and wrap are synced by dedicated effects below when props change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Replaces document text when switching files or loading full contents of a truncated file.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== text) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
        selection: { anchor: 0 },
      });
    }
  }, [text]);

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
  }, [path]);

  // Toggles soft line wrapping without resetting scroll or search state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  // Highlights the target line or line range and centers it in the viewport.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!line || view.state.doc.lines === 0) {
      view.dispatch({ effects: setTargetRange.of(null) });
      return;
    }
    const fromLine = Math.max(1, Math.min(line, view.state.doc.lines));
    const toLine = Math.max(fromLine, Math.min(endLine ?? line, view.state.doc.lines));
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
      if (viewRef.current !== view || view.state.doc.lines === 0) return;
      const safeLine = Math.min(centerLine, view.state.doc.lines);
      view.dispatch({
        effects: EditorView.scrollIntoView(view.state.doc.line(safeLine).from, { y: 'center' }),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [path, text, line, endLine, lineAt]);

  // Keeps CodeMirror's search panel synced with the header toggle and Ctrl/Cmd+F focus requests.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (findOpen) {
      if (!searchPanelOpen(view.state)) openSearchPanel(view);
      const input = view.dom.querySelector<HTMLInputElement>('.cm-file-search-input');
      input?.focus();
      input?.select();
    } else if (searchPanelOpen(view.state)) {
      closeSearchPanel(view);
    }
  }, [findOpen, findFocusAt]);

  // Opens the Go-to-line bar when requested from the file header.
  const prevGotoSignal = useRef(gotoSignal);
  useEffect(() => {
    if (gotoSignal === prevGotoSignal.current) return;
    prevGotoSignal.current = gotoSignal;
    interactRef.current?.();
    setGotoOpen(true);
  }, [gotoSignal]);

  useEffect(() => {
    if (!gotoOpen) return;
    gotoInputRef.current?.focus();
    gotoInputRef.current?.select();
  }, [gotoOpen]);

  function submitGoto() {
    const parsed = parseLineRange(gotoValue);
    if (!parsed) return;
    onSelectRange?.(parsed.line, parsed.endLine);
    setGotoOpen(false);
    setGotoValue('');
    viewRef.current?.focus();
  }

  return (
    <div className="file-code-wrap">
      {gotoOpen && (
        <form
          className="cm-file-goto"
          onSubmit={(event) => {
            event.preventDefault();
            submitGoto();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setGotoOpen(false);
              viewRef.current?.focus();
            }
          }}
        >
          <span className="cm-file-goto-label">{t('files:goto.open')}</span>
          <input
            ref={gotoInputRef}
            value={gotoValue}
            placeholder={t('files:goto.placeholder')}
            aria-label={t('files:goto.placeholder')}
            onChange={(event) => setGotoValue(event.target.value)}
          />
          <IconButton
            title={t('files:goto.go')}
            disabled={!parseLineRange(gotoValue)}
            onClick={submitGoto}
          >
            <CornerDownLeft />
          </IconButton>
          <IconButton
            title={t('common:close')}
            onClick={() => {
              setGotoOpen(false);
              viewRef.current?.focus();
            }}
          >
            <X />
          </IconButton>
        </form>
      )}
      <div className="file-code" ref={hostRef} />
    </div>
  );
}

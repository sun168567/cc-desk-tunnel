import { useCallback, useEffect, useMemo, useRef } from 'react';
import { defaultKeymap } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  language as languageOf,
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
import { askSelection } from './askLines.ts';
import { comparisonSlot, recolorComparison, showComparison } from './diffView.ts';
import { codeLanguageOf } from './fileViewer.ts';
import type { CodeLanguage } from './fileViewer.ts';
import { useT } from './i18n.ts';
import type { T } from './i18n.ts';
import {
  getAppliedLineSig,
  getEditorSnapshot,
  isEditorCacheKeyOpen,
  setAppliedLineSig,
  setEditorSnapshot,
} from './useFileTabs.ts';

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
    borderRadius: 'var(--radius-xs)',
    backgroundColor: 'var(--surface-2)',
    color: 'var(--muted)',
    fontSize: '11px',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 50%, transparent)',
    borderRadius: 'var(--radius-xs)',
  },
  // Semi-transparent search highlight keeps inner syntax token colors legible in both light and dark themes.
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 28%, transparent)',
    borderRadius: 'var(--radius-xs)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 48%, transparent)',
    outline: '1px solid var(--warn)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
    borderRadius: 'var(--radius-xs)',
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

// Colour and weight laid over stretches of the text, such as a log's terminal colours. They are cut from the same
// source as the text, so a change of text drops the old ones until the new arrive with it.
export type TextMark = { from: number; to: number; style: string };
const NO_MARKS: readonly TextMark[] = [];
const setMarks = StateEffect.define<readonly TextMark[]>();
const marksField = StateField.define<{ source: readonly TextMark[]; set: DecorationSet }>({
  create: () => ({ source: NO_MARKS, set: Decoration.none }),
  update(value, transaction) {
    let next = transaction.docChanged
      ? { ...value, set: value.set.map(transaction.changes) }
      : value;
    for (const effect of transaction.effects) {
      if (!effect.is(setMarks)) continue;
      const length = transaction.state.doc.length;
      const builder = new RangeSetBuilder<Decoration>();
      for (const mark of effect.value) {
        if (mark.to > length) break;
        builder.add(mark.from, mark.to, Decoration.mark({ attributes: { style: mark.style } }));
      }
      next = { source: effect.value, set: builder.finish() };
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.set),
});

// Scrolls to the last line, and once more after the editor has measured, for a view that has just been laid out.
function toEnd(view: EditorView) {
  view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.length, { y: 'end' }) });
  view.requestMeasure({
    read: () => null,
    write: () => {
      view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
    },
  });
}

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

type ViewerBridge = {
  t: T;
  suppressSearchCallback: boolean;
  activeCacheKey: string | null;
  onFindOpenChange?: (open: boolean) => void;
  onClearTargetLine?: () => void;
  onAskLines?: (from: number, to: number) => void;
};

// Module-level compartments and view bridge keep cached EditorStates portable even when CodeViewer unmounts across
// Markdown, image, or binary tabs and later remounts.
const languageCompartment = new Compartment();
const wrapCompartment = new Compartment();
const phrasesCompartment = new Compartment();
const viewBridge = new WeakMap<EditorView, ViewerBridge>();
let sharedSearchQuery: SearchQuery | null = null;
let lastHandledFindFocusAt = 0;

function createFileSearchPanel(fallbackT: T): (view: EditorView) => Panel {
  return (view: EditorView): Panel => {
    const getT = () => viewBridge.get(view)?.t ?? fallbackT;

    const dom = document.createElement('div');
    dom.className = 'cm-file-search';
    dom.setAttribute('role', 'search');

    const inputWrap = document.createElement('div');
    inputWrap.className = 'cm-file-search-box';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cm-file-search-input';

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

function buildEditorState(
  docText: string,
  t: T,
  wordWrap: boolean,
  languageExt: Extension = [],
): EditorState {
  return EditorState.create({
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
      marksField,
      phrasesCompartment.of(phrasesFor(t)),
      search({
        top: true,
        createPanel: createFileSearchPanel(t),
      }),
      keymap.of([
        ...searchKeymap,
        {
          key: 'Escape',
          run: (view) => {
            const activeRange = view.state.field(targetRangeField, false)?.range;
            if (!activeRange) return false;
            view.dispatch({ effects: setTargetRange.of(null) });
            viewBridge.get(view)?.onClearTargetLine?.();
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
            viewBridge.get(view)?.onClearTargetLine?.();
          }
          return false;
        },
      }),
      EditorView.updateListener.of((update) => {
        const query = getSearchQuery(update.state);
        if (!query.eq(getSearchQuery(update.startState))) {
          sharedSearchQuery = query;
        }
        const bridge = viewBridge.get(update.view);
        if (!bridge || bridge.suppressSearchCallback) return;
        const isOpen = searchPanelOpen(update.state);
        const wasOpen = searchPanelOpen(update.startState);
        if (isOpen !== wasOpen) {
          bridge.onFindOpenChange?.(isOpen);
        }
        const currentKey = bridge.activeCacheKey;
        if (currentKey !== null && isEditorCacheKeyOpen(currentKey)) {
          const scrollTop = update.view.scrollDOM.scrollTop;
          const scrollLeft = update.view.scrollDOM.scrollLeft;
          const block = update.view.lineBlockAtHeight(scrollTop);
          const topLine = update.state.doc.lineAt(block.from).number;
          setEditorSnapshot(currentKey, {
            state: update.state,
            scrollTop,
            scrollLeft,
            topLine,
            topOffset: scrollTop - block.top,
          });
        }
      }),
      languageCompartment.of(languageExt),
      comparisonSlot(),
      askSelection((view) => {
        const bridge = viewBridge.get(view);
        const run = bridge?.onAskLines;
        return run && { label: bridge.t('session:composer.ask'), run };
      }),
      wrapCompartment.of(wordWrap ? EditorView.lineWrapping : []),
    ],
  });
}

export default function CodeViewer({
  cacheKey,
  path,
  text: given,
  committed,
  gone = false,
  marks = NO_MARKS,
  wordWrap,
  line,
  endLine,
  lineAt,
  findOpen,
  findFocusAt,
  gotoSignal,
  follow,
  onFindOpenChange,
  onClearTargetLine,
  onAskLines,
}: {
  cacheKey: string;
  path: string;
  text: string;
  // The text the last commit has, to show what changed since; `gone` when the file is no longer there.
  committed?: string;
  gone?: boolean;
  marks?: readonly TextMark[];
  wordWrap: boolean;
  line?: number;
  endLine?: number;
  lineAt?: number;
  findOpen: boolean;
  findFocusAt: number;
  gotoSignal: number;
  // Output that grows at its end, such as a log: the view keeps to the bottom while the reader stays there
  // without a selection, and says when that changes. Raising `signal` brings the reader back to the bottom.
  follow?: { signal: number; onChange: (following: boolean) => void };
  onFindOpenChange?: (open: boolean) => void;
  onClearTargetLine?: () => void;
  // Puts lines selected here in the message being written; absent where there is none to put them in.
  onAskLines?: (from: number, to: number) => void;
}) {
  const t = useT();
  // As the editor holds it, so that a text is replaced only when it is another one.
  const text = useMemo(() => given.replace(/\r\n?/g, '\n'), [given]);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const tRef = useRef(t);
  const wordWrapRef = useRef(wordWrap);
  const findOpenRef = useRef(findOpen);
  const restoringScrollRef = useRef(false);
  const followRef = useRef(follow);
  const followingRef = useRef(true);
  const bridgeRef = useRef<ViewerBridge>({
    t,
    suppressSearchCallback: false,
    activeCacheKey: null,
    onFindOpenChange,
    onClearTargetLine,
    onAskLines,
  });

  useEffect(() => {
    tRef.current = t;
    wordWrapRef.current = wordWrap;
    findOpenRef.current = findOpen;
    followRef.current = follow;
    bridgeRef.current.t = t;
    bridgeRef.current.onFindOpenChange = onFindOpenChange;
    bridgeRef.current.onClearTargetLine = onClearTargetLine;
    bridgeRef.current.onAskLines = onAskLines;
  });

  const saveSnapshot = useCallback((key: string, view: EditorView) => {
    if (!isEditorCacheKeyOpen(key)) return;
    const scrollTop = view.scrollDOM.scrollTop;
    const scrollLeft = view.scrollDOM.scrollLeft;
    const block = view.lineBlockAtHeight(scrollTop);
    const topLine = view.state.doc.lineAt(block.from).number;
    let stateToSave = view.state;
    if (getDialog(view, 'cm-goto-line')) {
      // Drops the open Go-to-line dialog field from the saved snapshot so returning to the tab starts clean.
      const clean = buildEditorState(view.state.doc.toString(), tRef.current, wordWrapRef.current);
      const prevRange = view.state.field(targetRangeField, false)?.range ?? null;
      const prevQuery = getSearchQuery(view.state);
      stateToSave = clean.update({
        selection: view.state.selection,
        effects: [setTargetRange.of(prevRange), setSearchQuery.of(prevQuery)],
      }).state;
    }
    setEditorSnapshot(key, {
      state: stateToSave,
      scrollTop,
      scrollLeft,
      topLine,
      topOffset: scrollTop - block.top,
    });
  }, []);

  const setFollowing = useCallback((following: boolean) => {
    if (followingRef.current === following) return;
    followingRef.current = following;
    followRef.current?.onChange(following);
  }, []);

  // Creates the single EditorView host and keeps scroll offsets synced into the module-level snapshot store.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const bridge = bridgeRef.current;
    const view = new EditorView({
      state: buildEditorState('', tRef.current, wordWrapRef.current),
      parent: host,
    });
    viewBridge.set(view, bridge);
    viewRef.current = view;
    // Only the reader's own scrolling or selecting stops following: the editor also scrolls as it measures.
    let touchedAt = 0;
    const touched = () => {
      touchedAt = performance.now();
    };
    const judge = () => {
      if (!followRef.current) return;
      const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM;
      setFollowing(
        scrollHeight - scrollTop - clientHeight <= 32 && view.state.selection.main.empty,
      );
    };
    const onScroll = () => {
      if (restoringScrollRef.current) return;
      if (performance.now() - touchedAt < 1000) judge();
      const currentKey = bridge.activeCacheKey;
      if (currentKey !== null) saveSnapshot(currentKey, view);
    };
    const gestures = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
    for (const name of gestures) view.dom.addEventListener(name, touched, { passive: true });
    view.dom.addEventListener('pointerup', judge);
    view.dom.addEventListener('keyup', judge);
    view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      for (const name of gestures) view.dom.removeEventListener(name, touched);
      view.dom.removeEventListener('pointerup', judge);
      view.dom.removeEventListener('keyup', judge);
      view.scrollDOM.removeEventListener('scroll', onScroll);
      viewBridge.delete(view);
      viewRef.current = null;
      bridge.activeCacheKey = null;
      view.destroy();
    };
  }, [saveSnapshot, setFollowing]);

  // Swaps per-tab EditorState + scroll positions via `view.setState`, and updates modified documents in place while
  // mapping the previous top line onto the new document.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const bridge = bridgeRef.current;

    if (bridge.activeCacheKey !== cacheKey) {
      const prevKey = bridge.activeCacheKey;
      if (prevKey !== null) saveSnapshot(prevKey, view);

      bridge.activeCacheKey = cacheKey;
      const cached = getEditorSnapshot(cacheKey) as
        | {
            state: EditorState;
            scrollTop: number;
            scrollLeft: number;
            topLine: number;
            topOffset: number;
          }
        | undefined;
      let incomingState = cached
        ? cached.state
        : buildEditorState(text, tRef.current, wordWrapRef.current);
      const docChangedSinceCached = Boolean(cached && incomingState.doc.toString() !== text);
      if (incomingState.doc.toString() !== text) {
        const currentDoc = incomingState.doc.toString();
        const sel = incomingState.selection.main;
        incomingState = incomingState.update({
          changes: { from: 0, to: currentDoc.length, insert: text },
          selection: {
            anchor: Math.min(sel.anchor, text.length),
            head: Math.min(sel.head, text.length),
          },
        }).state;
      }

      restoringScrollRef.current = true;
      bridge.suppressSearchCallback = true;
      try {
        view.setState(incomingState);
        view.dispatch({
          effects: [
            wrapCompartment.reconfigure(wordWrapRef.current ? EditorView.lineWrapping : []),
            phrasesCompartment.reconfigure(phrasesFor(tRef.current)),
            ...(sharedSearchQuery ? [setSearchQuery.of(sharedSearchQuery)] : []),
          ],
        });
        if (findOpenRef.current && !searchPanelOpen(view.state)) {
          openSearchPanel(view);
        } else if (!findOpenRef.current && searchPanelOpen(view.state)) {
          closeSearchPanel(view);
        }
      } finally {
        bridge.suppressSearchCallback = false;
      }

      if (followRef.current) {
        restoringScrollRef.current = false;
        setFollowing(true);
        toEnd(view);
        return;
      }

      let targetScrollTop = 0;
      const targetScrollLeft = cached?.scrollLeft ?? 0;
      if (cached) {
        if (!docChangedSinceCached) {
          targetScrollTop = cached.scrollTop;
        } else if (view.state.doc.lines > 0) {
          const mappedLine = Math.max(1, Math.min(cached.topLine, view.state.doc.lines));
          const block = view.lineBlockAt(view.state.doc.line(mappedLine).from);
          targetScrollTop = Math.max(0, block.top + cached.topOffset);
        }
      }
      view.scrollDOM.scrollTop = targetScrollTop;
      view.scrollDOM.scrollLeft = targetScrollLeft;
      restoringScrollRef.current = false;
      saveSnapshot(cacheKey, view);

      if (
        Math.abs(view.scrollDOM.scrollTop - targetScrollTop) > 1 ||
        Math.abs(view.scrollDOM.scrollLeft - targetScrollLeft) > 1
      ) {
        const frame = requestAnimationFrame(() => {
          if (viewRef.current !== view || bridge.activeCacheKey !== cacheKey) return;
          restoringScrollRef.current = true;
          view.scrollDOM.scrollTop = targetScrollTop;
          view.scrollDOM.scrollLeft = targetScrollLeft;
          restoringScrollRef.current = false;
          saveSnapshot(cacheKey, view);
        });
        return () => cancelAnimationFrame(frame);
      }
      return;
    }

    const current = view.state.doc.toString();
    if (current === text) return;

    if (followRef.current && followingRef.current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
        selection: { anchor: text.length },
      });
      toEnd(view);
      saveSnapshot(cacheKey, view);
      return;
    }

    const prevLeft = view.scrollDOM.scrollLeft;
    const prevTop = view.scrollDOM.scrollTop;
    const prevBlock = view.lineBlockAtHeight(prevTop);
    const prevTopLine = view.state.doc.lineAt(prevBlock.from).number;
    const prevOffset = prevTop - prevBlock.top;
    const sel = view.state.selection.main;

    restoringScrollRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
        selection: {
          anchor: Math.min(sel.anchor, text.length),
          head: Math.min(sel.head, text.length),
        },
      });
      if (view.state.doc.lines > 0) {
        const mappedLine = Math.max(1, Math.min(prevTopLine, view.state.doc.lines));
        const nextBlock = view.lineBlockAt(view.state.doc.line(mappedLine).from);
        view.scrollDOM.scrollTop = Math.max(0, nextBlock.top + prevOffset);
        view.scrollDOM.scrollLeft = prevLeft;
      }
    } finally {
      restoringScrollRef.current = false;
    }
    saveSnapshot(cacheKey, view);
  }, [cacheKey, saveSnapshot, setFollowing, text]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    showComparison(view, committed === undefined ? null : { committed, gone, t });
  }, [cacheKey, text, committed, gone, t]);

  // Lays the marks over the text the effect above has just put in place, so they fit the document they are drawn on.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.field(marksField).source === marks) return;
    view.dispatch({ effects: setMarks.of(marks) });
  }, [cacheKey, text, marks]);

  // Back to the bottom when asked: the selection goes, so following resumes.
  const followSignal = follow?.signal ?? 0;
  const prevFollowSignal = useRef(followSignal);
  useEffect(() => {
    if (followSignal === prevFollowSignal.current) return;
    prevFollowSignal.current = followSignal;
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    setFollowing(true);
    toEnd(view);
  }, [followSignal, setFollowing]);

  // Loads the language grammar chunk dynamically based on file path.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const language = codeLanguageOf(path);
    if (!language) {
      view.dispatch({ effects: languageCompartment.reconfigure([]) });
      return;
    }
    let active = true;
    void loadLanguage(language).then((extension) => {
      if (active && viewRef.current === view && bridgeRef.current.activeCacheKey === cacheKey) {
        const first = !view.state.facet(languageOf);
        view.dispatch({ effects: languageCompartment.reconfigure(extension) });
        if (first) recolorComparison(view);
      }
    });
    return () => {
      active = false;
    };
  }, [cacheKey, path]);

  // Toggles soft line wrapping without resetting scroll or search state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  // Updates Go-to-line phrases and mounted search panel labels immediately when the UI language changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [phrasesCompartment.reconfigure(phrasesFor(t)), relabelSearchEffect.of(t)],
    });
  }, [t]);

  // Highlights the target line or line range, scrolling only when a new target request arrives rather than on tab switch.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!line || view.state.doc.lines === 0) {
      setAppliedLineSig(cacheKey, null);
      if (view.state.field(targetRangeField, false)?.range) {
        view.dispatch({ effects: setTargetRange.of(null) });
      }
      return;
    }
    const fromLine = Math.max(1, Math.min(line, view.state.doc.lines));
    const toLine = Math.max(fromLine, Math.min(endLine ?? line, view.state.doc.lines));
    const sig = `${line}:${endLine ?? ''}:${lineAt ?? ''}`;
    const alreadyScrolled = getAppliedLineSig(cacheKey) === sig;

    if (alreadyScrolled) {
      const existing = view.state.field(targetRangeField, false)?.range;
      if (!existing || existing.fromLine !== fromLine || existing.toLine !== toLine) {
        view.dispatch({ effects: setTargetRange.of({ fromLine, toLine }) });
      }
      return;
    }

    setAppliedLineSig(cacheKey, sig);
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
        bridgeRef.current.activeCacheKey !== cacheKey ||
        view.state.doc.lines === 0
      )
        return;
      const safeLine = Math.min(centerLine, view.state.doc.lines);
      view.dispatch({
        effects: EditorView.scrollIntoView(view.state.doc.line(safeLine).from, { y: 'center' }),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [cacheKey, text, line, endLine, lineAt]);

  // Keeps CodeMirror's search panel synced with the header toggle; focuses input only when `findFocusAt` advances.
  const prevFindFocusAt = useRef(findFocusAt);
  useEffect(() => {
    const view = viewRef.current;
    const focusRequested =
      findFocusAt > 0 &&
      (findFocusAt !== prevFindFocusAt.current || findFocusAt !== lastHandledFindFocusAt);
    prevFindFocusAt.current = findFocusAt;
    if (findFocusAt > 0) lastHandledFindFocusAt = findFocusAt;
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
      if (!searchPanelOpen(view.state)) {
        openSearchPanel(view);
      }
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

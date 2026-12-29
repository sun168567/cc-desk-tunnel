import {
  getChunks,
  getOriginalDoc,
  goToNextChunk,
  goToPreviousChunk,
  uncollapseUnchanged,
  unifiedMergeView,
} from '@codemirror/merge';
import { Compartment, EditorState, StateField } from '@codemirror/state';
import type { Extension, StateEffect, Text } from '@codemirror/state';
import { EditorView, keymap, showPanel } from '@codemirror/view';
import type { Panel } from '@codemirror/view';
import type { T } from './i18n.ts';
import { lineDiff } from './lineDiff.ts';

// What changed in a file since the last commit, laid over the viewer's text: the lines added are marked, the ones
// taken out stand above them, and long unchanged stretches are folded. For reading only.

type Comparison = { committed: string; gone: boolean; t: T };

const comparison = new Compartment();
// What the view compares with; null once the text under it was replaced, which the folds do not survive.
const comparedWith = StateField.define<Comparison | null>({
  create: () => null,
  update: (value, transaction) => (transaction.docChanged ? null : value),
});

const linesIn = (doc: Text, from: number, to: number) =>
  from >= to ? 0 : doc.lineAt(Math.min(to - 1, doc.length)).number - doc.lineAt(from).number + 1;

// The lines added and taken out, as counted beside the names of files.
export function changedLines(state: EditorState) {
  const before = getOriginalDoc(state);
  let added = 0;
  let removed = 0;
  for (const chunk of getChunks(state)?.chunks ?? []) {
    added += linesIn(state.doc, chunk.fromB, chunk.toB);
    removed += linesIn(before, chunk.fromA, chunk.toA);
  }
  return { added, removed };
}

function go(view: EditorView, forward: boolean) {
  if ((forward ? goToNextChunk : goToPreviousChunk)(view)) return true;
  // The only change, with the cursor in it already: it may be out of sight.
  const only = getChunks(view.state)?.chunks[0];
  if (only) view.dispatch({ effects: EditorView.scrollIntoView(only.fromB, { y: 'center' }) });
  return true;
}

const ARROW_UP = '<path d="m18 15-6-6-6 6"/>';
const ARROW_DOWN = '<path d="m6 9 6 6 6-6"/>';

function bar({ gone, t }: Comparison): (view: EditorView) => Panel {
  return (view) => {
    const dom = document.createElement('div');
    dom.className = 'cm-diff-bar';
    dom.setAttribute('role', 'group');
    dom.setAttribute('aria-label', t('files:diff.label'));
    const part = (name: string, text: string) => {
      const span = document.createElement('span');
      span.className = name;
      span.textContent = text;
      dom.append(span);
    };
    const button = (label: string, key: string, icon: string, forward: boolean) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.className = 'icon-button';
      element.title = `${label} (${key})`;
      element.setAttribute('aria-label', label);
      element.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>`;
      element.addEventListener('click', () => go(view, forward));
      dom.append(element);
    };
    const { added, removed } = changedLines(view.state);
    part('cm-diff-label', gone ? t('files:diff.gone') : t('files:diff.label'));
    if (added) part('cm-diff-added', `+${added}`);
    if (removed) part('cm-diff-removed', `−${removed}`);
    if (!gone) {
      part('grow', '');
      button(t('files:diff.previous'), 'Shift+F7', ARROW_UP, false);
      button(t('files:diff.next'), 'F7', ARROW_DOWN, true);
    }
    return { dom, top: true };
  };
}

// A match found or a line gone to within a folded stretch opens it.
const openFolds = EditorState.transactionExtender.of((transaction) => {
  if (!transaction.selection || transaction.docChanged) return null;
  const { startState: state } = transaction;
  const { from, to } = transaction.newSelection.main;
  if (state.doc.lineAt(from).number !== state.doc.lineAt(to).number) return null;
  const effects: StateEffect<number>[] = [];
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === 'function') continue;
    set.between(from, to, (start, end, { spec }) => {
      if (spec.block && start < end) effects.push(uncollapseUnchanged.of(start));
    });
  }
  return effects.length ? { effects } : null;
});

const theme = EditorView.theme({
  '&.cm-merge-b .cm-changedLine': {
    backgroundColor: 'color-mix(in srgb, var(--added) 11%, transparent)',
  },
  '&.cm-merge-b .cm-changedText': {
    background: 'color-mix(in srgb, var(--added) 24%, transparent)',
    borderRadius: '2px',
  },
  '.cm-deletedChunk': {
    padding: '0 16px 0 6px',
    backgroundColor: 'color-mix(in srgb, var(--danger) 9%, transparent)',
  },
  '&.cm-merge-b .cm-deletedChunk .cm-deletedText': {
    background: 'color-mix(in srgb, var(--danger) 22%, transparent)',
    borderRadius: '2px',
  },
  '&.cm-merge-b .cm-changedLineGutter': { background: 'var(--added)' },
  '& .cm-deletedLineGutter': { background: 'var(--danger)' },
  '& .cm-collapsedLines': {
    // No margin: the editor does not measure it, and the line numbers would stand beside other lines.
    padding: '3px 12px',
    background: 'var(--surface-2)',
    color: 'var(--muted)',
    fontFamily: 'inherit',
    fontSize: '11.5px',
  },
  '& .cm-collapsedLines:hover': { color: 'var(--text)' },
  '& .cm-collapsedLines:before, & .cm-collapsedLines:after': { content: 'none' },
});

function compare(value: Comparison): Extension {
  return [
    comparedWith.init(() => value),
    EditorState.phrases.of({
      '$ unchanged lines': value.t('files:diff.unchanged'),
      '$ more lines': value.t('files:diff.more'),
    }),
    unifiedMergeView({
      original: value.committed.replace(/\r\n?/g, '\n'),
      mergeControls: false,
      collapseUnchanged: {},
      diffConfig: { override: lineDiff },
    }),
    openFolds,
    showPanel.of(bar(value)),
    keymap.of([
      { key: 'F7', run: (view) => go(view, true) },
      { key: 'Shift-F7', run: (view) => go(view, false) },
    ]),
    theme,
  ];
}

// The place in an editor's extensions where a comparison goes.
export const comparisonSlot = (): Extension => comparison.of([]);

// Shows, changes or takes away the comparison, with the line at the top of the view staying there.
export function showComparison(view: EditorView, next: Comparison | null) {
  const now = view.state.field(comparedWith, false);
  if (
    next
      ? now?.committed === next.committed && now.gone === next.gone && now.t === next.t
      : now === undefined
  )
    return;
  put(view, next);
}

// The lines taken out get their colours as they are drawn, so they are drawn again once the grammar is there.
export function recolorComparison(view: EditorView) {
  const now = view.state.field(comparedWith, false);
  if (now) put(view, now);
}

function put(view: EditorView, next: Comparison | null) {
  const { scrollTop } = view.scrollDOM;
  const top = view.lineBlockAtHeight(scrollTop).from;
  // Taken out first: what is folded is worked out only as the comparison goes in.
  view.dispatch({ effects: comparison.reconfigure([]) });
  if (next) view.dispatch({ effects: comparison.reconfigure(compare(next)) });
  if (scrollTop > 0) view.dispatch({ effects: EditorView.scrollIntoView(top, { y: 'start' }) });
}

import { StateEffect, StateField } from '@codemirror/state';
import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, showTooltip, ViewPlugin } from '@codemirror/view';
import type { Tooltip } from '@codemirror/view';

// Lines selected in the viewer are offered to the message being written, by a button beside them.

export type AskLines = { label: string; run: (from: number, to: number) => void };

// The lines a selection covers; one that ends at the start of a line does not cover it. Null when nothing but
// white space is selected.
export function selectedLines(state: EditorState) {
  const { from, to } = state.selection.main;
  if (!/\S/.test(state.sliceDoc(from, to))) return null;
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to);
  return {
    from: first,
    to: last.from === to && last.number > first ? last.number - 1 : last.number,
  };
}

// `offer` is asked each time, as the editor's state outlives the view it was made for.
export function askSelection(offer: (view: EditorView) => AskLines | undefined): Extension {
  const show = StateEffect.define<null>();
  const button = (view: EditorView) => {
    const dom = document.createElement('div');
    dom.className = 'ask-selection';
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = offer(view)?.label ?? '';
    // Pressed, it leaves the selection as it is.
    element.addEventListener('mousedown', (event) => event.preventDefault());
    element.addEventListener('click', () => {
      const lines = selectedLines(view.state);
      if (lines) offer(view)?.run(lines.from, lines.to);
      view.dispatch({ selection: { anchor: view.state.selection.main.head } });
    });
    dom.append(element);
    return { dom };
  };
  const shown = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, transaction) {
      if (transaction.effects.some((effect) => effect.is(show))) {
        const { head, anchor } = transaction.state.selection.main;
        return { pos: head, above: head < anchor, create: button };
      }
      return transaction.selection || transaction.docChanged ? null : value;
    },
    provide: (field) => showTooltip.from(field),
  });
  // Only once the selection is made, not while it is drawn. The mouse may be released outside the editor.
  const made = ViewPlugin.define(
    (view) => {
      let pressed = false;
      const settle = () => {
        if (!view.dom.isConnected || !offer(view) || !selectedLines(view.state)) return;
        view.dispatch({ effects: show.of(null) });
      };
      const released = () => {
        if (pressed) setTimeout(settle);
        pressed = false;
      };
      document.addEventListener('mouseup', released);
      return {
        press: () => (pressed = true),
        settle,
        destroy: () => document.removeEventListener('mouseup', released),
      };
    },
    {
      eventHandlers: {
        mousedown(event) {
          if (event.button === 0) this.press();
        },
        keyup(event) {
          if (event.key === 'Shift') this.settle();
        },
      },
    },
  );
  return [shown, made];
}

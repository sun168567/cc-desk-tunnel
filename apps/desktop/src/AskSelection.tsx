import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useT } from './i18n.ts';

// What is selected of one message, or of a document in the file panel, as the reader sees it; null for nothing, or
// for more than one message.
export function selectedPassage(root: HTMLElement | null) {
  const selection = getSelection();
  if (!root || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const whole = (node: Node) =>
    (node instanceof Element ? node : node.parentElement)?.closest(
      '.message-content, .file-markdown',
    );
  const from = whole(range.startContainer);
  if (!from || !root.contains(from) || from !== whole(range.endContainer)) return null;
  const text = selection.toString().trim();
  return text ? { text, range } : null;
}

// A passage selected within `root` is offered to the message being written, by a button beside it.
export function AskSelection({
  root,
  ask,
}: {
  root: RefObject<HTMLElement | null>;
  ask: (text: string) => void;
}) {
  const t = useT();
  const [at, setAt] = useState<{ x: number; y: number; above: boolean } | null>(null);
  const button = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let pressed = false;
    const settle = () => {
      const found = selectedPassage(root.current);
      const box = found && [...found.range.getClientRects()].findLast((rect) => rect.width > 0);
      if (!box) return setAt(null);
      const above = box.bottom + 44 > innerHeight;
      setAt({ x: Math.min(box.right, innerWidth - 130), y: above ? box.top : box.bottom, above });
    };
    // Only once the selection is made; by touch, the system has its own menu for it.
    const down = (event: PointerEvent) => {
      if (button.current?.contains(event.target as Node)) return;
      setAt(null);
      pressed =
        event.button === 0 &&
        event.pointerType !== 'touch' &&
        !!root.current?.contains(event.target as Node);
    };
    const up = () => {
      if (pressed) setTimeout(settle);
      pressed = false;
    };
    const hide = () => setAt(null);
    const changed = () => {
      if (getSelection()?.isCollapsed !== false) hide();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up);
    document.addEventListener('selectionchange', changed);
    document.addEventListener('scroll', hide, true);
    addEventListener('resize', hide);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('selectionchange', changed);
      document.removeEventListener('scroll', hide, true);
      removeEventListener('resize', hide);
    };
  }, [root]);
  if (!at) return null;
  return (
    <div
      ref={button}
      className={`ask-selection floating ${at.above ? 'above' : ''}`}
      style={{ left: at.x, top: at.y }}
    >
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          const found = selectedPassage(root.current);
          setAt(null);
          if (found) ask(found.text);
        }}
      >
        {t('session:composer.ask')}
      </button>
    </div>
  );
}

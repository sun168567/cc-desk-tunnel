import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent } from 'react';
import { CornerDownLeft, Ellipsis, GripVertical, Pencil, Shrink, Trash2 } from 'lucide-react';
import type { Command, MessageQueue, QueueItem } from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';
import { IconButton, Menu, type MenuPosition } from './ui.tsx';

type PanelCommand<C = Extract<Command, { type: 'queue.remove' | 'queue.move' | 'queue.send' }>> =
  C extends Command ? Omit<C, 'requestId' | 'sessionId'> : never;

type Drag = {
  queue: MessageQueue;
  id: string;
  from: number;
  pointerId: number;
  startY: number;
  startScroll: number;
  pitch: number;
  dy: number;
  target: number;
};
type PendingMove = Pick<Drag, 'queue' | 'from' | 'target'>;

function dragPosition(drag: Drag, y: number, scroll: number, count: number) {
  const { from, pitch } = drag;
  const distance = y - drag.startY + (scroll - drag.startScroll);
  const dy = Math.max(-from * pitch, Math.min(distance, (count - 1 - from) * pitch));
  const target = Math.max(0, Math.min(count - 1, from + Math.round(dy / pitch)));
  return { dy, target };
}

function rowOffset({ from, target, pitch, dy }: Drag, index: number) {
  if (index === from) return dy;
  if (from < index && index <= target) return -pitch;
  if (target <= index && index < from) return pitch;
  return 0;
}

// On a touch screen a row's actions are in its menu, opened from the row.
const touch = () => matchMedia('(pointer: coarse)').matches;
// How long the mouse rests on a row before it opens out to its whole text; a keyboard focus opens it at once.
const EXPAND_DELAY = 500;

// The messages sent while Claude works that it has not taken yet, above the queue, as Claude Code shows the ones it
// queued by its prompt: Claude sees them at its next step, after the tool running now. Until then each can be taken
// back, into the message box to be changed, or away.
function Joining({
  messages,
  disabled,
  withdraw,
}: {
  messages: { id: string; text: string }[];
  disabled: boolean;
  withdraw: (id: string, text?: string) => void;
}) {
  const t = useT();
  return (
    <ol className="queue-joining">
      {messages.map((message) => (
        <li key={message.id} title={message.text}>
          <span className="queue-grip" title={t('session:delivery.waiting')}>
            <CornerDownLeft />
          </span>
          <span className="queue-preview">{message.text.split(/\r\n?|\n/, 1)[0]}</span>
          <IconButton
            className="queue-direct"
            title={t('session:queue.withdraw')}
            disabled={disabled}
            onClick={() => withdraw(message.id, message.text)}
          >
            <Pencil />
          </IconButton>
          <IconButton
            className="queue-direct"
            title={t('session:action.delete')}
            disabled={disabled}
            onClick={() => withdraw(message.id)}
          >
            <Trash2 />
          </IconButton>
        </li>
      ))}
    </ol>
  );
}

export default function QueuePanel({
  queue,
  joining,
  withdraw,
  hold,
  resume,
  disabled,
  request,
}: {
  queue: MessageQueue;
  joining: { id: string; text: string }[];
  withdraw: (id: string, text?: string) => void;
  // Why nothing is sent yet, where it is not plain to see; a paused queue goes on with `resume`.
  hold?: 'paused' | 'terminal' | 'background';
  resume: () => void;
  disabled: boolean;
  request: (command: PanelCommand, withdrawn?: string) => Promise<boolean>;
}) {
  const t = useT();
  const [menu, setMenu] = useState<(MenuPosition & { id: string }) | null>(null);
  const [gesture, setGesture] = useState<Drag | null>(null);
  const [pending, setPending] = useState<PendingMove | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const hover = useRef<number>(undefined);
  // Rows hidden past an edge of the box, which then fades out there.
  const [hidden, setHidden] = useState({ above: false, below: false });
  const list = useRef<HTMLOListElement>(null);
  // Any new session.queue supersedes both the drag and a move awaiting its broadcast.
  const drag = !disabled && gesture?.queue === queue ? gesture : null;
  const pointerId = drag?.pointerId;
  // The row shown whole: the one the mouse rests on or the keyboard is in, or the one whose menu is open.
  const open = drag ? null : (expanded ?? menu?.id);
  let items = queue.items;
  if (pending?.queue === queue) {
    items = items.slice();
    const [item] = items.splice(pending.from, 1);
    items.splice(pending.target, 0, item);
  }
  function measure() {
    const rows = list.current!;
    const above = rows.scrollTop > 0;
    const below = rows.scrollTop + rows.clientHeight < rows.scrollHeight - 1;
    if (above !== hidden.above || below !== hidden.below) setHidden({ above, below });
  }
  useLayoutEffect(measure, [items.length, open]);
  // The tray grows upwards as the row opens out: its menu moves up with the row's top, off the text.
  useLayoutEffect(() => {
    if (!menu) return;
    const row = list.current!.children[items.findIndex((item) => item.id === menu.id)];
    // Its top once it has opened out, whatever height its animation has got to.
    const y = row && row.getBoundingClientRect().bottom - row.scrollHeight;
    if (y != null && y !== menu.y) setMenu({ ...menu, y });
  }, [menu, items]);
  // A row opens out quickly from its one line; it closes at once.
  useLayoutEffect(() => {
    if (!open || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const row = list.current!.children[items.findIndex((item) => item.id === open)];
    if (!(row instanceof HTMLElement)) return;
    const from = parseFloat(getComputedStyle(row).minHeight);
    const to = row.offsetHeight;
    if (to > from)
      row.animate(
        [
          { height: `${from}px`, overflow: 'hidden' },
          { height: `${to}px`, overflow: 'hidden' },
        ],
        { duration: 120, easing: 'ease-out' },
      );
  }, [open]);
  useEffect(() => () => clearTimeout(hover.current), []);
  function enter(event: PointerEvent, id: string) {
    if (event.pointerType !== 'mouse') return;
    clearTimeout(hover.current);
    hover.current = window.setTimeout(() => setExpanded(id), EXPAND_DELAY);
  }
  function leave() {
    clearTimeout(hover.current);
    setExpanded(null);
  }
  useEffect(() => {
    if (pointerId == null) return;
    const captured = list.current!;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setGesture(null);
      }
    };
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('keydown', escape, true);
      if (captured.hasPointerCapture(pointerId)) captured.releasePointerCapture(pointerId);
    };
  }, [pointerId]);

  function start(event: PointerEvent, id: string, from: number) {
    if (disabled || drag || pending?.queue === queue || !event.isPrimary || event.button !== 0)
      return;
    event.preventDefault();
    const rows = list.current!;
    rows.setPointerCapture(event.pointerId);
    setMenu(null);
    leave();
    setGesture({
      queue,
      id,
      from,
      pointerId: event.pointerId,
      startY: event.clientY,
      startScroll: rows.scrollTop,
      pitch: event.currentTarget.closest('li')!.offsetHeight,
      dy: 0,
      target: from,
    });
  }
  function move(event: PointerEvent<HTMLOListElement>) {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rows = event.currentTarget;
    const { top, bottom } = rows.getBoundingClientRect();
    // Dragged past an edge of the box, the list scrolls to bring the rows beyond it within reach.
    if (event.clientY < top) rows.scrollTop -= 8;
    else if (event.clientY > bottom) rows.scrollTop += 8;
    const next = dragPosition(drag, event.clientY, rows.scrollTop, items.length);
    if (next.dy !== drag.dy) setGesture({ ...drag, ...next });
  }
  async function drop(event: PointerEvent<HTMLOListElement>) {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const { target } = dragPosition(
      drag,
      event.clientY,
      event.currentTarget.scrollTop,
      items.length,
    );
    setGesture(null);
    if (target === drag.from) return;
    const order = { queue, from: drag.from, target };
    setPending(order);
    if (!(await request({ type: 'queue.move', itemId: drag.id, index: target })))
      setPending((current) => (current === order ? null : current));
  }
  function cancel(event: PointerEvent) {
    if (event.target !== event.currentTarget) return;
    setGesture((current) => (current?.pointerId === event.pointerId ? null : current));
  }
  function showMenu(event: MouseEvent, id: string) {
    event.stopPropagation();
    const { left, top } = event.currentTarget.getBoundingClientRect();
    setMenu({ id, x: left, y: top, above: true });
  }
  const send = (item: QueueItem) => request({ type: 'queue.send', itemId: item.id });
  const edit = (item: QueueItem) => request({ type: 'queue.remove', itemId: item.id }, item.text);
  const remove = (item: QueueItem) => request({ type: 'queue.remove', itemId: item.id });
  const selected = menu && items.find((item) => item.id === menu.id);
  return (
    <section className="queue-panel" aria-label={t('session:queue.label')}>
      {joining.length > 0 && <Joining messages={joining} disabled={disabled} withdraw={withdraw} />}
      {hold && items.length > 0 && (
        <div className="queue-hold">
          <span>
            {t(
              hold === 'paused'
                ? 'session:queue.paused'
                : hold === 'terminal'
                  ? 'session:queue.waitTerminal'
                  : 'session:queue.waitBackground',
            )}
          </span>
          {hold === 'paused' && (
            <button type="button" className="link-button" disabled={disabled} onClick={resume}>
              {t('session:queue.resume')}
            </button>
          )}
        </div>
      )}
      <ol
        hidden={!items.length}
        className={
          [drag && 'sorting', hidden.above && 'fade-above', hidden.below && 'fade-below']
            .filter(Boolean)
            .join(' ') || undefined
        }
        ref={list}
        onScroll={measure}
        onPointerMove={move}
        onPointerUp={drop}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        {items.map((item, index) => (
          <li
            key={item.id}
            className={
              drag?.from === index ? 'dragging' : open === item.id ? 'expanded' : undefined
            }
            style={drag ? { transform: `translateY(${rowOffset(drag, index)}px)` } : undefined}
            onPointerEnter={(event) => {
              if (!drag) enter(event, item.id);
            }}
            onPointerLeave={leave}
            onFocus={(event) => {
              if (!drag && event.target.matches(':focus-visible')) setExpanded(item.id);
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) leave();
            }}
            onClick={(event) => {
              if (!disabled && touch()) showMenu(event, item.id);
            }}
          >
            <span
              className="queue-grip"
              aria-hidden="true"
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => start(event, item.id, index)}
            >
              <GripVertical />
            </span>
            {item.compact && <Shrink />}
            <span className="queue-preview">
              {item.compact
                ? t('session:composer.compact')
                : open === item.id
                  ? item.text
                  : item.text?.split(/\r\n?|\n/, 1)[0]}
            </span>
            {!item.compact && (
              <>
                <IconButton
                  className="queue-direct"
                  title={t('session:queue.now')}
                  disabled={disabled}
                  onClick={() => send(item)}
                >
                  <CornerDownLeft />
                </IconButton>
                <IconButton
                  className="queue-direct"
                  title={t('session:queue.withdraw')}
                  disabled={disabled}
                  onClick={() => edit(item)}
                >
                  <Pencil />
                </IconButton>
              </>
            )}
            <IconButton
              className="queue-direct"
              title={t('session:action.delete')}
              disabled={disabled}
              onClick={() => remove(item)}
            >
              <Trash2 />
            </IconButton>
            <IconButton
              className="queue-more"
              title={t('session:queue.itemOptions')}
              disabled={disabled}
              onClick={(event) => showMenu(event, item.id)}
            >
              <Ellipsis />
            </IconButton>
          </li>
        ))}
      </ol>
      {menu && selected && !disabled && (
        <Menu
          {...menu}
          label={t('session:queue.itemOptions')}
          items={[
            ...(selected.compact
              ? []
              : [
                  { label: t('session:queue.now'), run: () => send(selected) },
                  { label: t('session:queue.withdraw'), run: () => edit(selected) },
                ]),
            { label: t('session:action.delete'), run: () => remove(selected) },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </section>
  );
}

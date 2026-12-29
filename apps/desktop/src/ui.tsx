import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { MouseEvent, ReactNode, PointerEvent as ReactPointerEvent } from 'react';
import { Check, ChevronLeft, ChevronRight, X } from 'lucide-react';
import HelpLink from './HelpLink.tsx';
import { useT } from './i18n.ts';

// The help article explaining the pages shown inside it, given by whoever shows them (the settings).
export const PageHelp = createContext<string | null>(null);

// A settings page: its title, a line on what its settings apply to, and its sections.
// On wide screens the help "?" sits beside the title and `actions` at the far right; on narrow screens
// both share the explicit `.page-bar-actions` slot aligned with the mobile titlebar's right end.
export function Page({
  title,
  label = title,
  intro,
  actions,
  children,
}: {
  title: string;
  label?: string;
  intro?: ReactNode;
  // Beside the title on wide screens, and in the top bar's right slot on narrow screens.
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const help = useContext(PageHelp);
  return (
    <section className="page" aria-label={label}>
      <div className="page-body">
        {actions || help ? (
          <header className="page-header">
            <h1 className="page-title">{title}</h1>
            <div className="page-bar-actions">
              {help && <HelpLink article={help} subject={title} />}
              {actions && <div className="page-header-actions">{actions}</div>}
            </div>
          </header>
        ) : (
          <h1 className="page-title">{title}</h1>
        )}
        {intro && <p className="muted page-intro">{intro}</p>}
        {children}
      </div>
    </section>
  );
}
// One setting: what it is and does on the left, its control on the right. `help` is where the help explains it.
export function Row({
  title,
  detail,
  help,
  children,
}: {
  title: string;
  detail?: ReactNode;
  help?: string;
  children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <SettingText title={title} detail={detail} help={help} />
      {children}
    </div>
  );
}
// A setting's name, its "?" when the help says more of it, and its line of detail.
export function SettingText({
  title,
  detail,
  help,
}: {
  title: string;
  detail?: ReactNode;
  help?: string;
}) {
  return (
    <span>
      <strong>
        {title}
        {help && <HelpLink article={help} subject={title} className="setting-help" />}
      </strong>
      {detail && <small>{detail}</small>}
    </span>
  );
}
// A heading over a group of settings, with a "?" when the help explains the group.
export function SettingsHeading({ children, help }: { children: string; help?: string }) {
  return (
    <h2 className="page-heading">
      {children}
      {help && <HelpLink article={help} subject={children} className="setting-help" />}
    </h2>
  );
}

export function IconButton({
  title,
  onClick,
  children,
  disabled = false,
  className = '',
  'aria-pressed': ariaPressed,
  'aria-haspopup': ariaHaspopup,
  'aria-expanded': ariaExpanded,
}: {
  title: string;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  'aria-pressed'?: boolean;
  // A button that opens a menu.
  'aria-haspopup'?: 'menu';
  'aria-expanded'?: boolean;
}) {
  return (
    <button
      className={`icon-button ${className}`}
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={ariaPressed}
      aria-haspopup={ariaHaspopup}
      aria-expanded={ariaExpanded}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

export function Switch({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function Modal({
  title,
  onClose,
  help,
  children,
}: {
  title: string;
  onClose: () => void;
  // The help's article (or `article#heading`) on what the dialog does.
  help?: string;
  children: ReactNode;
}) {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-heading">
        <h2>
          {title}
          {help && <HelpLink article={help} onOpen={onClose} />}
        </h2>
        <IconButton title={t('common:close')} onClick={onClose}>
          <X />
        </IconButton>
      </div>
      {children}
    </dialog>
  );
}

type MenuEntry = {
  // Tells the item from the others where two may read the same (two files of one name); the label otherwise.
  id?: string;
  label: string;
  icon?: ReactNode;
  // A line under the label saying what the choice does.
  detail?: string;
  // Shown at the right edge: a keyboard shortcut or a current value.
  hint?: string;
  // Present on a choice among alternatives; the chosen one carries the mark.
  checked?: boolean;
  // One of several that may each be on: pressing it turns it on or off and leaves the menu open.
  multiple?: boolean;
  // May be pressed several times over: the menu stays open.
  stays?: boolean;
  disabled?: boolean;
  danger?: boolean;
  // A rule is drawn above this item.
  separated?: boolean;
};
// An item does something, or opens a menu of its own: `items`, which are disabled together when all of them are.
export type MenuItem = MenuEntry &
  ({ run: () => void; items?: undefined } | { items: MenuItem[]; run?: undefined });
export type MenuPosition = { x: number; y: number; above?: boolean };
// One menu serves right-click (opens at the pointer) and every button that opens a list beside itself.
export function Menu({
  label,
  x,
  y,
  above = false,
  heading,
  items,
  onClose,
}: MenuPosition & {
  label: string;
  heading?: string;
  items: MenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [opened] = useState(() => ({ width: innerWidth, height: innerHeight }));
  // How far the bottom of the window has moved since: a phone's keyboard goes as the button of a menu is pressed,
  // and a menu above its button, down by the message box, goes along with it.
  const [moved, setMoved] = useState(0);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const resized = () =>
      innerWidth === opened.width ? setMoved(innerHeight - opened.height) : onClose();
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', resized);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', resized);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="menu-levels">
      <MenuLevel
        label={label}
        heading={heading}
        items={items}
        place={(menu) => {
          const { width, height } = menu.getBoundingClientRect();
          const top = above ? y + moved - height : y + height > innerHeight - 8 ? y - height : y;
          return { left: Math.min(x, innerWidth - width - 8), top };
        }}
        placed={`${x} ${y} ${above} ${moved}`}
        focused
        onClose={onClose}
      />
    </div>
  );
}

// How long the pointer rests on an item before its submenu opens, so that one running down the list opens none, and
// how long it may rest on the way to a submenu that is open before the item under it counts. Both as in Radix UI's
// menus; Base UI opens after 100 ms too.
const SUBMENU_OPENS = 100;
const SUBMENU_WAITS = 300;
type Point = { x: number; y: number };
const within = ({ x, y }: Point, corners: Point[]) => {
  const sides = corners.map((a, index) => {
    const b = corners[(index + 1) % corners.length]!;
    return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
  });
  return sides.every((side) => side >= 0) || sides.every((side) => side <= 0);
};
const itemKey = (item: MenuItem) => item.id ?? item.label;
const itemDisabled = (item: MenuItem): boolean =>
  item.disabled || (item.items?.every(itemDisabled) ?? false);

// A menu, and the one that an item of it opened: beside it, or in its place where there is no room beside or no
// pointer to follow it with.
function MenuLevel({
  label,
  heading,
  items,
  place,
  placed,
  focused,
  back,
  onEnter,
  onClose,
}: {
  label: string;
  heading?: string;
  items: MenuItem[];
  // Where the menu goes, given its size; it is asked again when `placed` changes.
  place: (menu: HTMLElement) => { left: number; top: number };
  placed: string;
  // Opened by hand: its first item takes the focus.
  focused: boolean;
  // On a submenu: goes back to the menu it came from.
  back?: () => void;
  onEnter?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<{ key: string; focused: boolean } | null>(null);
  const [inPlace] = useState(() => matchMedia('(pointer: coarse), (max-width: 700px)').matches);
  const pressed = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Where the pointer was last on the open item, and the way from there to the near edge of its submenu.
  const last = useRef<Point | null>(null);
  const way = useRef<Point[] | null>(null);
  // The item whose submenu was open last, which takes the focus again.
  const from = useRef<string | null>(null);
  const parent = items.find((item) => item.items && itemKey(item) === open?.key);
  const replaced = inPlace && !!parent;
  const shown = replaced ? parent.items! : items;
  useLayoutEffect(() => {
    const menu = ref.current!;
    // Measured with the whole window beside it: where it was, its lines may have been wrapped to fit.
    menu.style.left = '0';
    const { left, top } = place(menu);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    if (!focused) return;
    const first = 'button:not(:disabled):not(.menu-back)';
    const button =
      (from.current && !replaced && buttonOf(from.current)) ||
      menu.querySelector<HTMLButtonElement>(first);
    button?.focus();
  }, [placed, focused, replaced]);
  useEffect(() => () => clearTimeout(timer.current), []);
  // An item that its own press disabled drops the focus: the next one takes it, and the keys go on working.
  useEffect(() => {
    if (!pressed.current?.disabled) return;
    pressed.current = null;
    ref.current!.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  });
  const buttonOf = (key: string) =>
    [...ref.current!.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.dataset.key === key,
    );
  function show(key: string, byHand: boolean) {
    clearTimeout(timer.current);
    way.current = null;
    setOpen({ key, focused: byHand });
  }
  function hide() {
    clearTimeout(timer.current);
    way.current = null;
    if (!open) return;
    from.current = open.key;
    buttonOf(open.key)?.focus();
    setOpen(null);
  }
  function over(item: MenuItem) {
    const key = itemKey(item);
    if (open?.key === key) {
      clearTimeout(timer.current);
      way.current = null;
      return;
    }
    hide();
    if (item.items && !itemDisabled(item))
      timer.current = setTimeout(() => show(key, false), SUBMENU_OPENS);
  }
  function moved(item: MenuItem, event: ReactPointerEvent) {
    if (inPlace || event.pointerType === 'touch') return;
    const point = { x: event.clientX, y: event.clientY };
    if (!way.current || !within(point, way.current)) {
      if (way.current || event.type === 'pointerenter') over(item);
      last.current = point;
      return;
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => over(item), SUBMENU_WAITS);
  }
  function left(item: MenuItem) {
    if (inPlace) return;
    if (open?.key !== itemKey(item)) return clearTimeout(timer.current);
    const box = ref.current!.nextElementSibling?.getBoundingClientRect();
    if (!box || !last.current) return;
    const after = box.left > ref.current!.getBoundingClientRect().left;
    const edge = after ? box.left : box.right;
    way.current = [last.current, { x: edge, y: box.top }, { x: edge, y: box.bottom }];
  }
  return (
    <>
      <div
        className="menu"
        role="menu"
        aria-label={replaced ? parent.label : label}
        ref={ref}
        onContextMenu={(event) => event.preventDefault()}
        onPointerEnter={onEnter}
        onKeyDown={(event) => {
          if (event.key === 'Escape' || (event.key === 'ArrowLeft' && (back || open))) {
            if (open) hide();
            else if (back) back();
            else onClose();
            return;
          }
          const buttons = [
            ...ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
          ];
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (event.key === 'ArrowRight' && buttons[at]?.ariaHasPopup) {
            event.preventDefault();
            show(buttons[at].dataset.key!, true);
          }
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          if (!inPlace) hide();
          const next = at + (event.key === 'ArrowDown' ? 1 : -1);
          buttons[(next + buttons.length) % buttons.length]?.focus();
        }}
      >
        {replaced ? (
          <>
            <button
              type="button"
              role="menuitem"
              className="menu-back"
              aria-label={t('common:menuBack', { name: parent.label })}
              onClick={hide}
            >
              <ChevronLeft />
              {parent.label}
            </button>
            <hr />
          </>
        ) : (
          heading && <p className="menu-heading">{heading}</p>
        )}
        {shown.map((item, index, all) => (
          <Fragment key={itemKey(item)}>
            {item.separated && !(replaced && !index) && <hr />}
            <button
              type="button"
              role={
                item.multiple
                  ? 'menuitemcheckbox'
                  : item.checked === undefined
                    ? 'menuitem'
                    : 'menuitemradio'
              }
              aria-checked={item.checked}
              aria-haspopup={item.items && 'menu'}
              aria-expanded={item.items && open?.key === itemKey(item)}
              aria-label={item.label}
              data-key={itemKey(item)}
              className={`${item.danger ? 'danger' : ''} ${item.detail ? 'detailed' : ''}`}
              disabled={itemDisabled(item)}
              onPointerEnter={(event) => moved(item, event)}
              onPointerMove={(event) => moved(item, event)}
              onPointerLeave={() => left(item)}
              onClick={(event) => {
                pressed.current = item.stays ? event.currentTarget : null;
                if (item.items) return show(itemKey(item), true);
                if (!item.multiple && !item.stays) onClose();
                item.run();
              }}
            >
              {item.icon ??
                (all.some((entry) => entry.icon) ? (
                  <span className="menu-icon-spacer" aria-hidden="true" />
                ) : null)}
              <span className="menu-label">
                {item.label}
                {item.detail && <small>{item.detail}</small>}
              </span>
              {item.hint && <kbd>{item.hint}</kbd>}
              {item.checked && <Check className="menu-check" />}
              {item.items && <ChevronRight className="menu-more" />}
            </button>
          </Fragment>
        ))}
      </div>
      {parent && !inPlace && (
        <MenuLevel
          key={open!.key}
          label={parent.label}
          items={parent.items!}
          // Its first item is level with the one that opened it.
          place={(menu) => {
            const { width, height } = menu.getBoundingClientRect();
            const beside = ref.current!.getBoundingClientRect();
            const right = beside.right - 4;
            return {
              left: right + width > innerWidth - 8 ? beside.left + 4 - width : right,
              top: Math.min(
                buttonOf(open!.key)!.getBoundingClientRect().top - 7,
                innerHeight - 8 - height,
              ),
            };
          }}
          placed={open!.key}
          focused={open!.focused}
          back={hide}
          onEnter={() => {
            clearTimeout(timer.current);
            way.current = null;
          }}
          onClose={onClose}
        />
      )}
    </>
  );
}

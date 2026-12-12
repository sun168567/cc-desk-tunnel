import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { Check, X } from 'lucide-react';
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

export type MenuItem = {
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
  disabled?: boolean;
  danger?: boolean;
  // A rule is drawn above this item.
  separated?: boolean;
  run: () => void;
};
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
  useLayoutEffect(() => {
    const menu = ref.current!;
    const { width, height } = menu.getBoundingClientRect();
    const top = above || y + height > innerHeight - 8 ? y - height : y;
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [x, y, above]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  return (
    <div
      className="menu"
      role="menu"
      aria-label={label}
      ref={ref}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          onClose();
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const buttons = [
          ...ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
        ];
        const next =
          buttons.indexOf(document.activeElement as HTMLButtonElement) +
          (event.key === 'ArrowDown' ? 1 : -1);
        buttons[(next + buttons.length) % buttons.length]?.focus();
      }}
    >
      {heading && <p className="menu-heading">{heading}</p>}
      {items.map((item, _index, all) => (
        <Fragment key={item.id ?? item.label}>
          {item.separated && <hr />}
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
            aria-label={item.label}
            className={`${item.danger ? 'danger' : ''} ${item.detail ? 'detailed' : ''}`}
            disabled={item.disabled}
            onClick={() => {
              if (!item.multiple) onClose();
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
          </button>
        </Fragment>
      ))}
    </div>
  );
}

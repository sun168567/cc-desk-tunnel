import { ArrowLeft, ArrowRight, PanelLeft, PanelRight, SquareTerminal } from 'lucide-react';
import { BrowserBusyDot, BrowserDialogDot } from './BrowserPanel.tsx';
import { useT } from './i18n.ts';
import { useConnectionName } from './shared.ts';
import { IconButton } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';

export type BarMenu = { label: string; items: MenuItem[] };

// The window's own top edge: it is the drag handle of the frameless desktop window, and carries the way back,
// the side column's switch, the menus and the state of the connection, named once there are several.
export default function TitleBar({
  title,
  back,
  forward,
  sideOpen,
  toggleSide,
  menus,
  openMenu,
  connected,
  adapterName,
  files,
}: {
  title: string;
  // Absent while there is nowhere to go.
  back?: () => void;
  forward?: () => void;
  sideOpen: boolean;
  toggleSide: () => void;
  menus: BarMenu[];
  openMenu: (menu: BarMenu, position: MenuPosition) => void;
  connected: boolean;
  adapterName: string;
  // The right side panel's switch (`bgOnly` in browser/mobile where only Background Tasks lives in the side panel).
  files?: {
    open: boolean;
    toggle: () => void;
    hint?: string;
    bgOnly?: boolean;
    runningCount?: number;
    // The panel shows the built-in browser: the button says when Claude is at work in it.
    web?: boolean;
  };
}) {
  const t = useT();
  const connectionName = useConnectionName();
  return (
    <header className="titlebar">
      <IconButton className="history-back" title={t('nav:back')} disabled={!back} onClick={back}>
        <ArrowLeft />
      </IconButton>
      <IconButton
        className="history-button"
        title={t('nav:forward')}
        disabled={!forward}
        onClick={forward}
      >
        <ArrowRight />
      </IconButton>
      <IconButton
        className="sidebar-toggle"
        title={sideOpen ? t('nav:collapseSidebar') : t('nav:expandSidebar')}
        onClick={toggleSide}
      >
        <PanelLeft />
      </IconButton>
      <nav className="titlebar-menus" aria-label={t('nav:menu')}>
        {menus.map((menu) => (
          <button
            type="button"
            key={menu.label}
            aria-haspopup="menu"
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              openMenu(menu, { x: box.left, y: box.bottom + 4 });
            }}
          >
            {menu.label}
          </button>
        ))}
      </nav>
      <h1>{title}</h1>
      {files && (
        <IconButton
          className={`files-toggle ${files.open ? 'active' : ''}`}
          title={
            files.bgOnly
              ? t(files.open ? 'nav:bg.close' : 'nav:bg.open')
              : files.hint
                ? t(files.open ? 'nav:files.closeWith' : 'nav:files.openWith', {
                    hint: files.hint,
                  })
                : t(files.open ? 'nav:files.close' : 'nav:files.open')
          }
          aria-pressed={files.open}
          onClick={files.toggle}
        >
          {files.bgOnly ? <SquareTerminal /> : <PanelRight />}
          {!files.open && files.web && <BrowserBusyDot />}
          {!files.open && files.web && <BrowserDialogDot />}
          {!files.open && (files.runningCount ?? 0) > 0 && (
            <span className="panel-count-badge" aria-hidden="true">
              {files.runningCount! > 9 ? '9+' : files.runningCount}
            </span>
          )}
        </IconButton>
      )}
      <span
        className="connection-status"
        title={connectionName ? `${connectionName} · ${adapterName}` : adapterName}
      >
        <span className={`connection-dot ${connected ? 'online' : ''}`} />
        {connectionName && <span className="connection-name">{connectionName}</span>}
        <span>{connected ? t('nav:connected') : t('nav:reconnecting')}</span>
        {!connectionName && <small>{adapterName}</small>}
      </span>
    </header>
  );
}

import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { ArrowRightToLine, CircleX, Copy, FolderTree, X } from 'lucide-react';
import { copyText } from './copy.tsx';
import { iconOf, placeIcon } from './fileIcons.tsx';
import { baseName } from './files.ts';
import type { FilePlace } from './files.ts';
import type { FileTab } from './fileViewer.ts';
import { useT } from './i18n.ts';
import type { MenuItem, MenuPosition } from './ui.tsx';

export default function FileTabs({
  tabs,
  activeKey,
  currentPlaceId,
  places,
  styleOf,
  changedLookup,
  narrow,
  narrowViewing,
  onToggleNarrowTree,
  onSelect,
  onPin,
  onClose,
  onCloseOthers,
  onCloseRight,
  onRevealInTree,
  onOpenMenu,
}: {
  tabs: FileTab[];
  activeKey: string | null;
  currentPlaceId: string;
  places: FilePlace[];
  styleOf: (placeId: string) => FilePlace['style'];
  changedLookup: (path: string) => boolean;
  narrow: boolean;
  narrowViewing: boolean;
  onToggleNarrowTree: () => void;
  onSelect: (key: string) => void;
  onPin: (key: string) => void;
  onClose: (key: string) => void;
  onCloseOthers: (key: string) => void;
  onCloseRight: (key: string) => void;
  onRevealInTree: (placeId: string, path: string) => void;
  onOpenMenu: (menu: MenuPosition & { items: MenuItem[] }) => void;
}) {
  const t = useT();
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!activeKey || !barRef.current) return;
    const activeEl = barRef.current.querySelector<HTMLElement>('.file-tab.active');
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeKey, tabs.length, narrowViewing]);

  const focusTabAt = (index: number) => {
    const next = tabs[index];
    if (!next) return;
    const nodes = barRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    nodes?.[index]?.focus();
    onSelect(next.key);
  };

  function handleTabListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!tabs.length) return;
    const tabNodes = [...(barRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const focusedIndex = tabNodes.indexOf(document.activeElement as HTMLElement);
    const currentIndex =
      focusedIndex >= 0
        ? focusedIndex
        : Math.max(
            0,
            tabs.findIndex((tab) => tab.key === activeKey),
          );
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      focusTabAt((currentIndex + 1) % tabs.length);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      focusTabAt((currentIndex - 1 + tabs.length) % tabs.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusTabAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusTabAt(tabs.length - 1);
    } else if (event.key === 'Delete') {
      const target = tabs[currentIndex];
      if (!target) return;
      event.preventDefault();
      const survivor = tabNodes[currentIndex + 1] ?? tabNodes[currentIndex - 1];
      survivor?.focus();
      onClose(target.key);
    }
  }

  function openContextMenu(event: ReactMouseEvent, tab: FileTab, index: number) {
    event.preventDefault();
    event.stopPropagation();
    onOpenMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        {
          label: t('files:tab.close'),
          icon: <X />,
          run: () => onClose(tab.key),
        },
        {
          label: t('files:tab.closeOthers'),
          icon: <CircleX />,
          disabled: tabs.length <= 1,
          run: () => onCloseOthers(tab.key),
        },
        {
          label: t('files:tab.closeRight'),
          icon: <ArrowRightToLine />,
          disabled: index >= tabs.length - 1,
          run: () => onCloseRight(tab.key),
        },
        {
          label: t('files:copyPath'),
          icon: <Copy />,
          separated: true,
          run: () => void copyText(tab.path),
        },
        {
          label: t('files:tab.revealInTree'),
          icon: <FolderTree />,
          run: () => onRevealInTree(tab.place, tab.path),
        },
      ],
    });
  }

  const focusableKey = activeKey ?? tabs[0]?.key ?? null;

  return (
    <div className="file-tabs-row">
      {narrow && (
        <button
          type="button"
          className={`file-tabs-tree-toggle ${!narrowViewing ? 'active' : ''}`}
          title={t('files:backToFolder')}
          aria-label={t('files:backToFolder')}
          aria-pressed={!narrowViewing}
          onClick={onToggleNarrowTree}
        >
          <FolderTree />
        </button>
      )}
      <div
        className="file-tabs"
        role="tablist"
        aria-label={t('files:tab.list')}
        ref={barRef}
        onKeyDown={handleTabListKeyDown}
        onWheel={(event) => {
          if (event.deltaY && !event.deltaX && barRef.current) {
            barRef.current.scrollLeft += event.deltaY;
          }
        }}
      >
        {tabs.map((tab, index) => {
          const tabStyle = styleOf(tab.place);
          const name = baseName(tabStyle, tab.path);
          const shownActive = (!narrow || narrowViewing) && tab.key === activeKey;
          const tabPlace = places.find((entry) => entry.id === tab.place);
          const foreign = tab.place !== currentPlaceId;
          const modified = tab.place === 'local' && changedLookup(tab.path);
          return (
            <div
              key={tab.key}
              role="tab"
              tabIndex={tab.key === focusableKey ? 0 : -1}
              aria-selected={shownActive}
              className={`file-tab ${shownActive ? 'active' : ''} ${tab.pinned ? 'pinned' : 'preview'}`}
              title={foreign && tabPlace ? `${tabPlace.label} · ${tab.path}` : tab.path}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(tab.key);
                }
              }}
              onClick={(event) => {
                onSelect(tab.key);
                if (event.detail >= 2) onPin(tab.key);
              }}
              onDoubleClick={() => onPin(tab.key)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelect(tab.key);
                }
              }}
              onContextMenu={(event) => openContextMenu(event, tab, index)}
            >
              {iconOf(name)}
              <span className="file-tab-name">{name}</span>
              {modified && <span className="file-tab-modified" title={t('files:changed')} />}
              {foreign && tabPlace && (
                <span
                  className="file-tab-device"
                  title={t('files:tab.onDevice', { place: tabPlace.label })}
                >
                  {placeIcon(tabPlace)}
                </span>
              )}
              <button
                type="button"
                className="file-tab-close"
                tabIndex={-1}
                title={t('files:tab.close')}
                aria-label={`${t('files:tab.close')} ${name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(tab.key);
                }}
              >
                <X />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

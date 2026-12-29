import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  BookOpen,
  ChevronDown,
  Code2,
  Copy,
  CornerDownLeft,
  Download,
  Ellipsis,
  ExternalLink,
  FileDiff,
  FileText,
  Folder,
  FolderTree,
  Search,
  WrapText,
} from 'lucide-react';
import { copyText } from './copy.tsx';
import { iconOf } from './fileIcons.tsx';
import type { FilePlace } from './files.ts';
import { collapseBreadcrumbs, fileBreadcrumbs } from './fileViewer.ts';
import type { BreadcrumbStep, FileTab } from './fileViewer.ts';
import { useT } from './i18n.ts';
import { followLink, linkMenu } from './linkActions.ts';
import { isMac } from './platform.ts';
import { comparing, showsCode } from './useFileTabs.ts';
import type { TabContent } from './useFileTabs.ts';
import { IconButton } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';

let measureCanvas: HTMLCanvasElement | null = null;

function measureTextPx(text: string, font: string): number {
  if (typeof document === 'undefined') return text.length * 8;
  measureCanvas ??= document.createElement('canvas');
  const context = measureCanvas.getContext('2d');
  if (!context) return text.length * 8;
  context.font = font;
  return context.measureText(text).width;
}

export default function FileHeader({
  tab,
  tabStyle,
  projectPath,
  content,
  wordWrap,
  findOpen,
  splitMenuOpen,
  onToggleSource,
  onToggleCompare,
  onToggleWordWrap,
  onToggleFind,
  onGotoLine,
  onRevealFolder,
  onRevealFileInTree,
  onDownload,
  onMessage,
  onOpenMenu,
}: {
  tab: FileTab;
  tabStyle: FilePlace['style'];
  projectPath: string | null;
  content: TabContent | undefined;
  wordWrap: boolean;
  findOpen: boolean;
  splitMenuOpen: boolean;
  onToggleSource: () => void;
  onToggleCompare: () => void;
  onToggleWordWrap: () => void;
  onToggleFind: () => void;
  onGotoLine: () => void;
  onRevealFolder: (placeId: string, folderPath: string) => void;
  onRevealFileInTree: (placeId: string, filePath: string) => void;
  onDownload: (placeId: string, paths: string[]) => void;
  onMessage: (text: string) => void;
  onOpenMenu: (
    menu: MenuPosition & { heading?: string; items: MenuItem[]; fromSplit?: boolean },
  ) => void;
}) {
  const t = useT();
  const crumbsRef = useRef<HTMLElement>(null);
  const [crumbsWidth, setCrumbsWidth] = useState(320);
  const [computedFont, setComputedFont] = useState(
    "12.5px 'Segoe UI', 'Microsoft YaHei', sans-serif",
  );

  useEffect(() => {
    const box = crumbsRef.current;
    if (!box) return;
    const sync = () => {
      if (box.clientWidth > 0) setCrumbsWidth(box.clientWidth);
      const style = getComputedStyle(box);
      setComputedFont(`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(box);
    return () => observer.disconnect();
  }, [tab.key]);

  const steps = fileBreadcrumbs(tabStyle, tab.path, projectPath);
  const collapsed = collapseBreadcrumbs(steps, crumbsWidth, (step, isFile) => {
    const font = isFile ? `600 ${computedFont.replace(/^\S+\s+/, '')}` : computedFont;
    const width = Math.ceil(measureTextPx(step.label, font));
    return isFile ? width + 28 : Math.min(180, width + 22);
  });

  const showingCode = showsCode(tab, content);
  const showingChanges = comparing(tab, content);
  const canSearch = content?.shown?.kind === 'text' || content?.shown?.kind === 'markdown';
  const findShortcut = isMac ? '⌘F' : 'Ctrl+F';
  const gotoShortcut = isMac ? '⌥⌘G' : 'Ctrl+Alt+G';

  async function openSplitDropdown(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const treeItem: MenuItem = {
      label: t('files:tab.revealInTree'),
      icon: <FolderTree />,
      run: () => onRevealFileInTree(tab.place, tab.path),
    };
    const gotoItems: MenuItem[] = showingCode
      ? [
          {
            label: t('files:goto.open'),
            icon: <CornerDownLeft />,
            hint: gotoShortcut,
            run: onGotoLine,
          },
        ]
      : [];

    if (tab.place === 'local') {
      const built = await linkMenu(
        { kind: 'path', path: tab.path, line: tab.line, endLine: tab.endLine },
        (said) => said && onMessage(said),
        (text) => void copyText(text),
      );
      onOpenMenu({
        x: rect.right,
        y: rect.bottom + 4,
        heading: built.heading,
        fromSplit: true,
        items: [...built.items, { ...treeItem, separated: true }, ...gotoItems],
      });
      return;
    }

    const textBody =
      content?.shown?.kind === 'text' || content?.shown?.kind === 'markdown'
        ? content.shown.text
        : null;
    onOpenMenu({
      x: rect.right,
      y: rect.bottom + 4,
      fromSplit: true,
      items: [
        {
          label: t('files:downloadHere'),
          icon: <Download />,
          run: () => onDownload(tab.place, [tab.path]),
        },
        {
          label: t('files:copyPath'),
          icon: <Copy />,
          separated: true,
          run: () => void copyText(tab.path),
        },
        ...(textBody !== null
          ? [
              {
                label: t('session:link.copyContent'),
                icon: <FileText />,
                run: () => void copyText(textBody),
              },
            ]
          : []),
        { ...treeItem, separated: true },
        ...gotoItems,
      ],
    });
  }

  const renderStep = (step: BreadcrumbStep, isLast: boolean) =>
    isLast ? (
      <span className="file-viewer-crumb current" key={step.path} title={step.path}>
        {iconOf(step.label)}
        <b className="file-viewer-crumb-name">{step.label}</b>
      </span>
    ) : (
      <button
        type="button"
        className="file-viewer-crumb"
        key={step.path}
        title={step.path}
        onClick={() => onRevealFolder(tab.place, step.path)}
      >
        <span>{step.label}</span>
      </button>
    );

  return (
    <header className="file-preview-head">
      <nav className="file-viewer-crumbs" aria-label={t('files:crumbs.path')} ref={crumbsRef}>
        {collapsed.head.map((step, index) =>
          renderStep(
            step,
            collapsed.collapsed.length === 0 &&
              collapsed.tail.length === 0 &&
              index === collapsed.head.length - 1,
          ),
        )}
        {collapsed.collapsed.length > 0 && (
          <button
            type="button"
            className="file-viewer-crumb ellipsis"
            title={t('files:crumbs.more')}
            aria-label={t('files:crumbs.more')}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onOpenMenu({
                x: rect.left,
                y: rect.bottom + 4,
                items: collapsed.collapsed.map((step) => ({
                  label: step.label,
                  icon: <Folder className="file-icon folder" />,
                  run: () => onRevealFolder(tab.place, step.path),
                })),
              });
            }}
          >
            <Ellipsis />
          </button>
        )}
        {collapsed.tail.map((step, index) => renderStep(step, index === collapsed.tail.length - 1))}
      </nav>

      <div className="file-viewer-actions">
        {content?.committed !== undefined && !content.gone && (
          <IconButton
            title={showingChanges ? t('files:diff.whole') : t('files:diff.show')}
            className={showingChanges ? 'active' : ''}
            onClick={onToggleCompare}
          >
            <FileDiff />
          </IconButton>
        )}
        {content?.shown?.kind === 'markdown' && !showingChanges && (
          <IconButton
            title={tab.source ? t('files:rendered') : t('files:source')}
            className={tab.source ? 'active' : ''}
            onClick={onToggleSource}
          >
            {tab.source ? <BookOpen /> : <Code2 />}
          </IconButton>
        )}
        {showingCode && (
          <IconButton
            title={t('files:wordWrap')}
            className={wordWrap ? 'active' : ''}
            onClick={onToggleWordWrap}
          >
            <WrapText />
          </IconButton>
        )}
        {canSearch && (
          <button
            type="button"
            className={`icon-button ${findOpen && showingCode ? 'active' : ''}`}
            title={`${t('files:find.open')} (${findShortcut})`}
            aria-label={t('files:find.open')}
            aria-pressed={findOpen && showingCode}
            onClick={onToggleFind}
          >
            <Search />
          </button>
        )}
        <div className="file-open-split">
          {tab.place === 'local' ? (
            <button
              type="button"
              className="icon-button split-main"
              title={t('files:openDefault')}
              aria-label={t('files:openDefault')}
              onClick={() =>
                void followLink(
                  {
                    kind: 'path',
                    path: tab.path,
                    line: tab.line,
                    endLine: tab.endLine,
                  },
                  (said) => said && onMessage(said),
                )
              }
            >
              <ExternalLink />
            </button>
          ) : (
            <button
              type="button"
              className="icon-button split-main"
              title={t('files:downloadHere')}
              aria-label={t('files:downloadHere')}
              onClick={() => onDownload(tab.place, [tab.path])}
            >
              <Download />
            </button>
          )}
          <button
            type="button"
            className={`icon-button split-arrow ${splitMenuOpen ? 'active' : ''}`}
            title={t('files:openMore')}
            aria-label={t('files:openMore')}
            aria-expanded={splitMenuOpen}
            onClick={(event) => void openSplitDropdown(event)}
          >
            <ChevronDown />
          </button>
        </div>
      </div>
    </header>
  );
}

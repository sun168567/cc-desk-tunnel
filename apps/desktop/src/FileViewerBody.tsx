import { lazy, Suspense, useRef } from 'react';
import { AlertCircle, Download, ExternalLink, LoaderCircle, RefreshCw } from 'lucide-react';
import { AskSelection } from './AskSelection.tsx';
import { iconOf } from './fileIcons.tsx';
import { baseName, formatSize, parentOf } from './files.ts';
import type { FilePlace } from './files.ts';
import type { FilePassage, FileTab } from './fileViewer.ts';
import { useT } from './i18n.ts';
import { followLink } from './linkActions.ts';
import { LinkPlace } from './links.ts';
import { comparing, editorCacheKey, FULL_READ_LIMIT, showsCode } from './useFileTabs.ts';
import type { TabContent } from './useFileTabs.ts';

const RichText = lazy(() => import('./RichText.tsx'));
const CodeViewer = lazy(() => import('./CodeViewer.tsx'));

export default function FileViewerBody({
  sessionKey,
  tab,
  tabStyle,
  content,
  wordWrap,
  findOpen,
  findFocusAt,
  gotoSignal,
  onFindOpenChange,
  onClearTargetLine,
  onAsk,
  onRefresh,
  onLoadFull,
  onDownload,
  onMessage,
}: {
  sessionKey: string;
  tab: FileTab;
  tabStyle: FilePlace['style'];
  content: TabContent | undefined;
  wordWrap: boolean;
  findOpen: boolean;
  findFocusAt: number;
  gotoSignal: number;
  onFindOpenChange: (open: boolean) => void;
  onClearTargetLine: () => void;
  onAsk?: (passage: FilePassage) => void;
  onRefresh: () => void;
  onLoadFull: () => void;
  onDownload: (placeId: string, paths: string[]) => void;
  onMessage: (text: string) => void;
}) {
  const t = useT();
  const page = useRef<HTMLDivElement>(null);
  const fileName = baseName(tabStyle, tab.path);
  const showingCode = showsCode(tab, content);

  const renderContent = () => {
    if (content?.error) {
      return (
        <div className="file-state error" role="alert">
          <span className="file-state-badge">
            <AlertCircle />
          </span>
          <p className="file-empty-note">{content.error}</p>
          <button type="button" className="button secondary compact" onClick={onRefresh}>
            <RefreshCw />
            <span>{t('files:refresh')}</span>
          </button>
        </div>
      );
    }
    if (!content?.shown) {
      return (
        <div className="file-state loading" role="status">
          <LoaderCircle className="file-spin" />
          <p className="file-empty-note">{t('files:reading')}</p>
        </div>
      );
    }
    const shown = content.shown;
    if (shown.kind === 'image') {
      return (
        <div className="file-image-stage">
          <img className="file-image" src={shown.url} alt={fileName} />
          <span className="file-image-caption">
            {fileName} · {formatSize(content.size)}
          </span>
        </div>
      );
    }
    if (shown.kind === 'binary') {
      return (
        <div className="file-state" role="note">
          <span className="file-state-badge">{iconOf(fileName)}</span>
          <b>{t('files:noPreview')}</b>
          {content.size ? (
            <span className="file-empty-hint">{formatSize(content.size)}</span>
          ) : null}
          <div className="file-state-actions">
            {tab.place === 'local' ? (
              <button
                type="button"
                className="button secondary compact"
                onClick={() =>
                  void followLink(
                    { kind: 'path', path: tab.path },
                    (said) => said && onMessage(said),
                  )
                }
              >
                <ExternalLink />
                <span>{t('files:openDefault')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="button secondary compact"
                onClick={() => onDownload(tab.place, [tab.path])}
              >
                <Download />
                <span>{t('files:downloadHere')}</span>
              </button>
            )}
          </div>
        </div>
      );
    }
    if (shown.kind === 'markdown' && !showingCode) {
      const localContext =
        tab.place === 'local'
          ? { projectPath: parentOf(tabStyle, tab.path), here: true, browser: false }
          : null;
      return (
        <div className="file-markdown" ref={page}>
          {onAsk && <AskSelection root={page} ask={(text) => onAsk({ text })} />}
          <LinkPlace.Provider value={localContext}>
            <Suspense fallback={<pre>{shown.text}</pre>}>
              <RichText text={shown.text} />
            </Suspense>
          </LinkPlace.Provider>
        </div>
      );
    }
    return (
      <Suspense
        fallback={
          <div className="file-state loading" role="status">
            <LoaderCircle className="file-spin" />
            <p className="file-empty-note">{t('files:reading')}</p>
          </div>
        }
      >
        <CodeViewer
          cacheKey={editorCacheKey(sessionKey, tab.key)}
          path={tab.path}
          text={shown.text}
          committed={comparing(tab, content) ? content.committed : undefined}
          gone={content.gone}
          wordWrap={wordWrap}
          line={tab.line}
          endLine={tab.endLine}
          lineAt={tab.lineAt}
          findOpen={findOpen}
          findFocusAt={findFocusAt}
          gotoSignal={gotoSignal}
          onFindOpenChange={onFindOpenChange}
          onClearTargetLine={onClearTargetLine}
          onAskLines={onAsk && ((from, to) => onAsk({ from, to }))}
        />
      </Suspense>
    );
  };

  return (
    <>
      {content?.truncated && content.shown?.kind !== 'image' && (
        <div className="file-truncated">
          <span>
            {t('files:truncated')}
            {content.size ? ` (${formatSize(content.size)})` : ''}
          </span>
          {!content.fullLoaded && content.size <= FULL_READ_LIMIT && (
            <button type="button" className="link-button" onClick={onLoadFull}>
              {t('files:loadFull')}
            </button>
          )}
        </div>
      )}
      <div
        className={`file-preview-body ${showingCode ? 'is-code' : ''}`}
        aria-busy={Boolean(content?.refreshing)}
      >
        {renderContent()}
      </div>
    </>
  );
}

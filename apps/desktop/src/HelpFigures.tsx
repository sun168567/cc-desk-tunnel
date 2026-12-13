import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpToLine,
  Bell,
  BellOff,
  Blocks,
  Bot,
  Brain,
  CaseSensitive,
  FileText,
  FolderCode,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Code2,
  Copy,
  CornerDownLeft,
  Ellipsis,
  Eraser,
  Eye,
  FolderOpen,
  Globe,
  GripVertical,
  HardDrive,
  Import,
  KeyRound,
  ListFilter,
  Laptop,
  Monitor,
  Pencil,
  Regex,
  Plus,
  RotateCw,
  ScrollText,
  Search,
  Server,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldQuestion,
  Shrink,
  Smartphone,
  Square,
  SquareDashedMousePointer,
  SquareTerminal,
  TextCursorInput,
  Timer,
  Trash2,
  User,
  WholeWord,
  X,
} from 'lucide-react';
import Favicon from './BrowserFavicon.tsx';
import { useT } from './i18n.ts';
import type { Figure as Name } from './help-content.ts';
import { modes } from './PermissionMenu.tsx';
import { modeDetail, modeName } from './modes.ts';
import TaskChecklist from './TaskChecklist.tsx';
import { MemoryMembers } from './MemoryDialog.tsx';

// What the find's picture looks for: the name of a branch, the same in every language.
const FIND_EXAMPLE = 'dev/built-in-browser';

// Pictures for the help, drawn with the window's own colours and shapes so that they look like what the user will
// meet: the computers around the service, an approval card, the mode menu, a terminal. Names are the user's own
// where the window knows them.
export default function Figure({
  name,
  here,
  others,
  browser = false,
}: {
  name: Name;
  here: string;
  others: string[];
  browser?: boolean;
}) {
  const t = useT();
  const other = others[0] ?? t('help:figures.anotherComputer');
  switch (name) {
    case 'map':
      return <DeviceMap here={browser ? null : here} others={others} />;
    case 'approval':
      return (
        <Approval
          tool="Bash"
          command="npm install --save-dev vitest"
          device={here}
          note={t('help:figures.runsOn', { device: here })}
        />
      );
    case 'remote-approval':
      return (
        <Approval
          tool="Bash"
          command={`ssh device-${slug(other)}-pwsh  # Remove-Item .\\build -Recurse`}
          device={other}
          note={t('help:figures.runsOn', { device: other })}
        />
      );
    // A safety check's card in Auto approval: the removal, why it is asked about, and the time left to answer.
    case 'safety-approval':
      return (
        <Approval
          tool="Bash"
          command={`ssh device-${slug(other)}-bash  # rm -rf ~`}
          device={other}
          note=""
          safety={`Dangerous rm operation on critical path: ~ (on device-${slug(other)}-bash)`}
        />
      );
    case 'modes':
      return (
        <div className="fig fig-modes" aria-hidden="true">
          <p className="fig-menu-heading">{t('session:mode.question')}</p>
          {modes.map(({ value, icon: Icon }, index) => (
            <div className={`fig-mode${index === 0 ? ' current' : ''}`} key={value}>
              <Icon />
              <span>
                <strong>
                  {modeName(t, value)}
                  {index === 0 && <em>{t('help:figures.default')}</em>}
                </strong>
                <small>{modeDetail(t, value)}</small>
              </span>
              {index === 0 && <Check className="fig-mode-check" />}
            </div>
          ))}
        </div>
      );
    case 'terminal':
      return (
        <div className="fig fig-terminal" aria-hidden="true">
          <div className="fig-terminal-bar">
            <i />
            <i />
            <i />
            <span>{t('help:figures.terminal.title')}</span>
          </div>
          <pre>
            <span className="t-dim">PS D:\work\web-app&gt; </span>
            <span className="t-cmd">ccdt</span>
            {'\n'}
            <span className="t-dim">{t('help:figures.terminal.session')}</span>
            {'\n\n'}
            <span className="t-accent">✻</span> Claude Code
            {'\n'}
            <span className="t-dim">────────────────────────────────</span>
            {'\n'}
            <span className="t-you">{t('help:figures.terminal.you')}</span>
            {'\n'}
            <span className="t-accent">●</span> {t('help:figures.terminal.claude')}
          </pre>
        </div>
      );
    // ccdt's compose box under Claude Code, as the terminal draws it: a bar of hints in reverse video, the draft.
    case 'compose':
      return (
        <div className="fig fig-terminal" aria-hidden="true">
          <div className="fig-terminal-bar">
            <i />
            <i />
            <i />
            <span>{t('help:figures.terminal.title')}</span>
          </div>
          <pre>
            <span className="t-accent">●</span> {t('help:figures.compose.claude')}
            {'\n'}
            <span className="t-dim">{t('help:figures.compose.working')}</span>
            {'\n'}
            <span className="t-bar">{t('help:figures.compose.hint')}</span>
            {'\n> '}
            {t('help:figures.compose.draft')}
            <span className="t-bar"> </span>
          </pre>
        </div>
      );
    // The find bar in its own classes, its scope opened beside a reply with the current match.
    case 'find': {
      const [before, after] = t('help:figures.find.reply', { branch: '\u0000' }).split('\u0000');
      const kinds = [
        { kind: 'user', Icon: User, on: true },
        { kind: 'assistant', Icon: Bot, on: true },
        { kind: 'thinking', Icon: Brain, on: false },
        { kind: 'toolInput', Icon: SquareTerminal, on: false },
        { kind: 'toolOutput', Icon: ScrollText, on: true },
      ] as const;
      return (
        <div className="fig fig-find" aria-hidden="true" inert>
          <div className="conversation-find">
            <div className="find-row">
              <div className="find-box">
                <Search className="find-icon" />
                <span className="fig-find-query">{FIND_EXAMPLE}</span>
                <span className="find-toggles">
                  {[CaseSensitive, WholeWord, Regex].map((Icon, index) => (
                    <span className="icon-button find-toggle" key={index}>
                      <Icon />
                    </span>
                  ))}
                </span>
              </div>
              <span className="icon-button find-scope changed">
                <ListFilter />
              </span>
              <span className="find-status">
                <span className="find-count">3 / 12+</span>
                <span className="find-earlier">
                  <ArrowUpToLine />
                  {t('session:find.earlier')}
                </span>
              </span>
              <span className="find-nav">
                <span className="icon-button">
                  <ArrowUp />
                </span>
                <span className="icon-button">
                  <ArrowDown />
                </span>
                <span className="icon-button">
                  <X />
                </span>
              </span>
            </div>
          </div>
          <div className="fig-find-body">
            <div className="menu fig-find-menu">
              <p className="menu-heading">{t('session:find.scope')}</p>
              {kinds.map(({ kind, Icon, on }) => (
                <span className="fig-find-kind" key={kind}>
                  <Icon />
                  <span>{t(`session:find.kind.${kind}`)}</span>
                  {on && <Check className="menu-check" />}
                </span>
              ))}
            </div>
            <p className="fig-find-reply">
              {before}
              <mark className="fig-find-current">{FIND_EXAMPLE}</mark>
              {after}
            </p>
          </div>
        </div>
      );
    }
    // The queue as it comes out from behind the message box while Claude works, in the tray's own classes.
    case 'queue':
      return (
        <div className="fig fig-queue" aria-hidden="true">
          <section className="queue-panel">
            <ol>
              {[t('help:figures.queue.first'), t('help:figures.queue.second'), null].map((text) => (
                <li key={text ?? 'compact'}>
                  <span className="queue-grip">
                    <GripVertical />
                  </span>
                  {text === null && <Shrink />}
                  <span className="queue-preview">{text ?? t('session:composer.compact')}</span>
                  {text !== null && (
                    <>
                      <span className="icon-button queue-direct">
                        <CornerDownLeft />
                      </span>
                      <span className="icon-button queue-direct">
                        <Pencil />
                      </span>
                    </>
                  )}
                  <span className="icon-button queue-direct">
                    <Trash2 />
                  </span>
                  <span className="icon-button queue-more">
                    <Ellipsis />
                  </span>
                </li>
              ))}
            </ol>
          </section>
          <div className="fig-queue-box">
            <span>{t('help:figures.queue.draft')}</span>
            <ArrowUp />
          </div>
        </div>
      );
    case 'agents':
      return (
        <div className="fig fig-agents" aria-hidden="true">
          <p className="fig-flow-label">{t('help:figures.agents.inbound')}</p>
          <div className="fig-flow">
            <div className="fig-box">
              <Code2 />
              <strong>{t('help:figures.agents.callers')}</strong>
              <small>{t('help:figures.agents.callersExamples')}</small>
            </div>
            <div className="fig-arrow">
              <code>ccdt -p</code>
              <code>ccdt acp</code>
              <ArrowRight />
            </div>
            <div className="fig-box accent">
              <Server />
              <strong>{t('help:figures.agents.server')}</strong>
              <small>{t('help:figures.agents.serverNote')}</small>
            </div>
          </div>
          <p className="fig-flow-label">{t('help:figures.agents.outbound')}</p>
          <div className="fig-flow">
            <div className="fig-box accent">
              <Server />
              <strong>Claude</strong>
              <small>{t('help:figures.agents.inSession')}</small>
            </div>
            <div className="fig-arrow">
              <code>codex exec</code>
              <ArrowRight />
            </div>
            <div className="fig-box">
              <Bot />
              <strong>{t('help:figures.agents.local')}</strong>
              <small>{t('help:figures.agents.localNote')}</small>
            </div>
          </div>
        </div>
      );
    case 'cache':
      return (
        <div className="fig fig-cache" aria-hidden="true">
          <div className="fig-cache-track">
            <span className="warm" />
            <span className="cold" />
            <i className="fig-cache-mark start" style={{ left: '0%' }} />
            <i className="fig-cache-mark compact" style={{ left: '60%' }} />
            <i className="fig-cache-mark expire" style={{ left: '72%' }} />
          </div>
          <div className="fig-cache-labels">
            <span style={{ left: '0%' }}>{t('help:figures.cache.last')}</span>
            <span className="compact" style={{ left: '60%' }}>
              {t('help:figures.cache.compact')}
            </span>
            <span className="expire" style={{ left: '72%' }}>
              {t('help:figures.cache.expire')}
            </span>
          </div>
          <p className="fig-cache-note">{t('help:figures.cache.note')}</p>
        </div>
      );
    // The account page with an API key kept beside the subscription, and the session showing what it costs.
    case 'api-key':
      return (
        <div className="fig fig-export fig-api-key" aria-hidden="true">
          <p className="fig-label">{t('account:credential.use')}</p>
          <div className="segmented">
            <button type="button" tabIndex={-1} aria-pressed={false}>
              {t('account:credential.subscription')}
            </button>
            <button type="button" tabIndex={-1} aria-pressed>
              {t('account:credential.apiKeyBilled')}
            </button>
          </div>
          <p className="fig-label">
            <KeyRound /> API key
          </p>
          <p>
            <code>sk-ant-…a1B2</code> <small>{t('account:apiKey.inUse')}</small>
          </p>
          <p className="fig-label">{t('help:figures.apiKey.session')}</p>
          <span className="quota-note">{t('session:quota.apiKeyCost', { cost: '$0.42' })}</span>
          <p className="fig-quota-note">{t('account:credential.useDetail')}</p>
        </div>
      );
    case 'quota':
      return (
        <div className="fig fig-quota" aria-hidden="true">
          <p className="fig-quota-title">{t('help:figures.quota.title')}</p>
          <div className="fig-quota-row">
            <span>
              <Monitor /> {t('help:figures.quota.desktop')}
            </span>
            <div className="fig-quota-bar">
              <i style={{ width: '84%' }} />
            </div>
            <b>{t('help:figures.quota.double')}</b>
          </div>
          <div className="fig-quota-row">
            <span>
              <SquareTerminal /> ccdt
            </span>
            <div className="fig-quota-bar">
              <i className="lean" style={{ width: '42%' }} />
            </div>
            <b>1×</b>
          </div>
          <p className="fig-quota-note">{t('help:figures.quota.note')}</p>
        </div>
      );
    case 'devices':
      return (
        <div className="fig fig-sidebar" aria-hidden="true">
          <div className="fig-side-row heading">
            <Laptop />
            <strong>{t('help:figures.devices.heading')}</strong>
            <ChevronDown className="end" />
          </div>
          <div className="fig-side-row device">
            <ChevronDown />
            <span>{other}</span>
            <em className="online">{t('nav:online')}</em>
          </div>
          <div className="fig-side-row project hover">
            <FolderOpen />
            <span>{t('help:figures.devices.folder')}</span>
            <Plus className="end fig-pulse" />
          </div>
          <div className="fig-side-row session">{t('help:figures.devices.session')}</div>
          {others.slice(1, 3).map((name) => (
            <div className="fig-side-row device" key={name}>
              <ChevronRight />
              <span>{name}</span>
              <em className="online">{t('nav:online')}</em>
            </div>
          ))}
          {others.length > 3 && (
            <div className="fig-side-row device">
              <span className="fig-more">
                {t('help:figures.devices.more', { count: others.length - 3 })}
              </span>
            </div>
          )}
          <p className="fig-side-tip">{t('help:figures.devices.tip')}</p>
        </div>
      );
    // The project's "Memory…" dialog, its list as the dialog draws it.
    case 'shared-memory':
      return (
        <div className="fig fig-export" aria-hidden="true">
          <p className="fig-dialog-title">{t('help:figures.shared-memory.title')}</p>
          <p className="fig-label">{t('help:figures.shared-memory.shared')}</p>
          <MemoryMembers
            members={[
              {
                computer: other,
                server: false,
                name: 'app',
                path: '/home/me/app',
                reason: 'remote',
              },
              {
                computer: here,
                server: false,
                name: 'app-fix',
                path: 'D:\\work\\app-fix',
                reason: 'manual',
              },
            ]}
          />
        </div>
      );
    case 'sync':
      return (
        <div className="fig fig-sync" aria-hidden="true">
          <div className="fig-sync-side">
            <p>
              <Laptop /> {t('help:figures.sync.computer')}
            </p>
            <SyncedFiles />
          </div>
          <div className="fig-sync-arrow">
            <ArrowRight />
            <span>{t('help:figures.sync.copy')}</span>
          </div>
          <div className="fig-sync-side server">
            <p>
              <Server /> {t('help:figures.sync.server')}
            </p>
            <SyncedFiles />
            <small>{t('help:figures.sync.reads')}</small>
          </div>
        </div>
      );
    case 'export':
      return (
        <div className="fig fig-export" aria-hidden="true">
          <p className="fig-dialog-title">{t('session:exportDialog.title')}</p>
          <p className="fig-label">{t('session:exportDialog.content')}</p>
          {(['answers', 'said', 'all'] as const).map((key, index) => (
            <div className={`fig-mode${index === 0 ? ' current' : ''}`} key={key}>
              <span>
                <strong>{t(`session:exportDialog.${key}.label`)}</strong>
                <small>{t(`session:exportDialog.${key}.detail`)}</small>
              </span>
              {index === 0 && <Check className="fig-mode-check" />}
            </div>
          ))}
          <p className="fig-label">{t('session:exportDialog.range')}</p>
          <div className="fig-range">
            <span>{t('session:exportDialog.every')}</span>
            <span className="current">
              {t('session:exportDialog.recent')} 5 {t('session:exportDialog.turnsUnit')}
            </span>
          </div>
        </div>
      );
    case 'folders':
      return (
        <div className="fig fig-folders" aria-hidden="true">
          <div className="fig-crumb">
            <span>/data/state/native/3f2a…</span>
            <i className="fig-pulse">
              <FolderCode />
            </i>
            <i className="fig-pulse">
              <Brain />
            </i>
          </div>
          <div className="fig-folders-legend">
            <span>
              <FolderCode /> {t('help:figures.folders.work')}
            </span>
            <span>
              <Brain /> {t('help:figures.folders.records')}
            </span>
          </div>
        </div>
      );
    case 'file-path':
      return (
        <div className="fig fig-folders fig-file-path" aria-hidden="true">
          <div className="fig-crumb">
            <ArrowUp className="fig-path-up" />
            <span>
              <b className="fig-pulse">{t('files:drives')}</b> › D: › projects
            </span>
            <i className="fig-pulse">
              <TextCursorInput />
            </i>
          </div>
          <ul className="fig-path-drives">
            <li>
              <HardDrive /> C:
            </li>
            <li className="current">
              <HardDrive /> D:
            </li>
          </ul>
          <div className="fig-crumb fig-path-box">
            <ArrowUp className="fig-path-up" />
            <span>D:\projects\app\README.md</span>
            <CornerDownLeft />
          </div>
        </div>
      );
    case 'tasks':
      return (
        <div className="fig fig-tasks" aria-hidden="true" inert>
          <TaskChecklist
            working
            tasks={[
              { id: '1', content: t('help:figures.tasks.read'), status: 'completed' },
              {
                id: '2',
                content: t('help:figures.tasks.change'),
                activeForm: t('help:figures.tasks.changing'),
                status: 'in_progress',
              },
              { id: '3', content: t('help:figures.tasks.check'), status: 'pending' },
            ]}
          />
          <div className="fig-message-box">{t('session:composer.placeholder')}</div>
        </div>
      );
    // A program on the server reaching a service of this computer through a forward.
    case 'forward':
      return (
        <div className="fig fig-sync" aria-hidden="true">
          <div className="fig-sync-side server">
            <p>
              <Server /> {t('help:figures.forward.server')}
            </p>
            <ul className="fig-files">
              <li>
                <SquareTerminal />
                <code>curl 127.0.0.1:8080</code>
              </li>
            </ul>
            <small>{t('help:figures.forward.program')}</small>
          </div>
          <div className="fig-sync-arrow">
            <ArrowRight />
            <span>{t('help:figures.forward.channel')}</span>
          </div>
          <div className="fig-sync-side">
            <p>
              <Laptop /> {browser ? other : here}
            </p>
            <ul className="fig-files">
              <li>
                <Globe />
                <code>127.0.0.1:3000</code>
              </li>
            </ul>
            <small>{t('help:figures.forward.reaches')}</small>
          </div>
        </div>
      );
    // The desktop client asking the user about a forward Claude requests.
    case 'forward-request':
      return (
        <div className="fig fig-export" aria-hidden="true">
          <p className="fig-dialog-title">{t('settings:forwards.request.title')}</p>
          <p className="fig-label">
            {t('settings:forwards.request.from', { title: t('help:figures.forward.session') })}
          </p>
          <div className="fig-mode current">
            <span>
              <strong>web</strong>
              <small>
                {t('settings:forwards.route', { port: 8080, target: '127.0.0.1:3000' })}
              </small>
            </span>
          </div>
          <p className="fig-label">{t('settings:forwards.request.note')}</p>
          <div className="fig-range fig-answer">
            <span>{t('settings:forwards.request.decline')}</span>
            <span className="current">{t('settings:forwards.request.accept')}</span>
          </div>
        </div>
      );
    // Claude on the server calling local MCP servers hosted by this computer's client over the channel.
    case 'mcp':
      return (
        <div className="fig fig-sync" aria-hidden="true">
          <div className="fig-sync-side server">
            <p>
              <Server /> {t('help:figures.mcp.server')}
            </p>
            <ul className="fig-files">
              <li>
                <Bot />
                <span>{t('help:figures.mcp.session')}</span>
              </li>
            </ul>
            <small>{t('help:figures.mcp.auto')}</small>
          </div>
          <div className="fig-sync-arrow">
            <ArrowRight />
            <span>{t('help:figures.mcp.channel')}</span>
          </div>
          <div className="fig-sync-side">
            <p>
              <Laptop /> {browser ? other : here}
            </p>
            <ul className="fig-files">
              <li>
                <Blocks />
                <code>playwright</code>
              </li>
              <li>
                <Globe />
                <code>figma</code>
              </li>
            </ul>
            <small>{t('help:figures.mcp.hosted')}</small>
          </div>
        </div>
      );
    // Long-lived background services started by Claude with `services` and held directly by this computer's client.
    case 'bg-services':
      return (
        <div className="fig fig-sync" aria-hidden="true">
          <div className="fig-sync-side server">
            <p>
              <Server /> {t('help:figures.bg.server')}
            </p>
            <ul className="fig-files">
              <li>
                <SquareTerminal />
                <code>services run · services log</code>
              </li>
            </ul>
            <small>{t('help:figures.bg.session')}</small>
          </div>
          <div className="fig-sync-arrow">
            <ArrowRight />
            <span>{t('help:figures.bg.channel')}</span>
          </div>
          <div className="fig-sync-side">
            <p>
              <Laptop /> {browser ? other : here}
            </p>
            <ul className="fig-files">
              <li>
                <Activity />
                <code>dev-web</code>
              </li>
              <li>
                <Code2 />
                <code>tsc-watch</code>
              </li>
            </ul>
            <small>{t('help:figures.bg.held')}</small>
          </div>
        </div>
      );
    case 'bg-panel':
      return (
        <div className="fig fig-bg-panel" aria-hidden="true">
          <div className="fig-bg-head">
            <span className="file-place-only">
              <SquareTerminal />
              {t('files:bg.title')}
            </span>
            <span className="fig-bg-entry fig-pulse">
              <SquareTerminal />
              <i className="panel-count-badge">1</i>
            </span>
          </div>
          <div className="fig-bg-cols">
            <div className="fig-bg-list">
              <div className="bg-group-head">
                <Laptop />
                <span>{browser ? other : t('files:place.local')}</span>
              </div>
              <div className="file-row bg-row selected">
                <span className="bg-status-dot running" />
                <span className="file-name bg-row-name">dev-web</span>
                <span className="bg-row-time">{t('common:span.minutes', { m: 3, s: 12 })}</span>
              </div>
              <div className="file-row bg-row">
                <CircleCheck className="bg-status-icon ok" />
                <span className="file-name bg-row-name">build</span>
                <span className="bg-row-time">{t('common:ago.minutes', { n: 2 })}</span>
              </div>
            </div>
            <div className="fig-bg-detail">
              <div className="fig-bg-detail-head">
                <span className="bg-status-dot running" />
                <strong>dev-web</strong>
                <span className="grow" />
                <Square />
                {!browser && <RotateCw />}
              </div>
              <div className="bg-command-bar">
                <span className="bg-shell-tag">pwsh</span>
                <code className="bg-command-text">npm run dev</code>
                <Copy className="fig-bg-copy" />
              </div>
              <pre className="fig-bg-log">
                {'VITE v6.0  ready in 140 ms\nLocal:   http://localhost:5173/'}
              </pre>
            </div>
          </div>
        </div>
      );
    // The browser in the side panel while Claude works in it: the user's tab and Claude's group apart, the site's
    // shield, its pointer on the page, and the bar the user takes over from.
    case 'browser':
      return (
        <div className="fig fig-browser" aria-hidden="true">
          <div className="fig-browser-tabs">
            <span className="fig-browser-tab mine">docs</span>
            <Plus />
            <i className="fig-browser-divider" />
            <span className="fig-browser-group">
              <Bot />
              <span className="fig-browser-tab">
                <i className="fig-browser-dot" />
                shop-web
                <X />
              </span>
            </span>
            <span className="grow" />
            <Globe className="fig-browser-on" />
          </div>
          <div className="fig-browser-bar">
            <ArrowLeft />
            <ArrowRight />
            <RotateCw />
            <span className="fig-browser-address">
              <ShieldCheck />
              localhost:5173
            </span>
            <SquareDashedMousePointer />
            <Ellipsis />
          </div>
          <div className="fig-browser-page">
            <i className="fig-browser-line wide" />
            <i className="fig-browser-line" />
            <span className="fig-browser-button">
              <i />
              <span className="fig-browser-pointer">
                {/* Claude's arrow as the page draws it (browser-agent.mjs pointerScript). */}
                <svg viewBox="0 0 24 25">
                  <path d="M2.97 4.6Q3 3 4.17 4.09L15.65 14.8Q17.26 16.3 15.1 15.89L9.26 14.77Q7.88 14.51 7.12 15.68L3.86 20.66Q2.66 22.5 2.7 20.3Z" />
                </svg>
                <b>Claude</b>
              </span>
            </span>
          </div>
          <div className="fig-browser-status">
            <i className="fig-browser-dot" />
            <span>{t('browser:status.click')}</span>
            <span className="grow" />
            <span className="button compact">{t('browser:takeover.take')}</span>
          </div>
        </div>
      );
    // The list of sites: what each has kept here, whether Claude may use it, and the way to take it back.
    case 'browser-sites':
      return (
        <div className="fig fig-browser-sites" aria-hidden="true">
          <ul className="browser-site-list">
            {(
              [
                ['localhost:5173', 'allow', true, false, 3],
                ['example.com', 'ask', true, true, 0],
                ['example.org', 'block', false, false, 0],
              ] as const
            ).map(([host, access, signedIn, imported, minutes]) => (
              <li key={host}>
                <Favicon tab={{ url: `https://${host}` }} />
                <span className="browser-site-host">{host}</span>
                {signedIn && (
                  <span className="browser-site-badge">
                    <KeyRound />
                  </span>
                )}
                {imported && (
                  <span className="browser-site-badge">
                    <Import />
                  </span>
                )}
                <span className="grow" />
                {minutes > 0 && (
                  <small className="browser-site-used">
                    <Bot />
                    {t('common:ago.minutes', { n: minutes })}
                  </small>
                )}
                <span className="browser-access">
                  {(['allow', 'ask', 'block'] as const).map((item) => (
                    <button
                      type="button"
                      key={item}
                      tabIndex={-1}
                      aria-checked={item === access}
                      className={`access-${item}`}
                    >
                      {item === 'allow' ? (
                        <ShieldCheck />
                      ) : item === 'ask' ? (
                        <ShieldQuestion />
                      ) : (
                        <ShieldBan />
                      )}
                    </button>
                  ))}
                </span>
                <Eraser className="fig-browser-eraser" />
              </li>
            ))}
          </ul>
        </div>
      );
    case 'notify':
      return (
        <div className="fig fig-notify" aria-hidden="true">
          <div className="fig-notify-row">
            <span>
              <Bell /> {t('help:figures.notify.waiting')}
            </span>
            <ArrowRight className="fig-notify-arrow" />
            <span className="fig-notify-to">
              <Monitor /> {t('help:figures.notify.here')}
              <Smartphone /> {t('help:figures.notify.phone')}
            </span>
          </div>
          <div className="fig-notify-row quiet">
            <span>
              <BellOff /> {t('help:figures.notify.muted')}
            </span>
            <ArrowRight className="fig-notify-arrow" />
            <span className="fig-notify-to">
              <X /> {t('help:figures.notify.nothing')}
            </span>
          </div>
          <div className="fig-notify-row quiet">
            <span>
              <ChevronDown />
              <span className="fig-notify-name">{other}</span>
              <BellOff className="fig-notify-bell" />
            </span>
            <ArrowRight className="fig-notify-arrow" />
            <span className="fig-notify-to">
              <Smartphone /> {t('help:figures.notify.deviceQuietTo')}
            </span>
          </div>
          <div className="fig-notify-row quiet">
            <span>
              <Eye /> {t('help:figures.notify.viewed')}
            </span>
            <ArrowRight className="fig-notify-arrow" />
            <span className="fig-notify-to">
              <X /> {t('help:figures.notify.seen')}
            </span>
          </div>
        </div>
      );
  }
}

// What the sync carries, as the project and the server both hold it.
function SyncedFiles() {
  return (
    <ul className="fig-files">
      {['CLAUDE.md', '.claude/skills/', '.claude/rules/'].map((name) => (
        <li key={name}>
          {name.endsWith('/') ? <FolderOpen /> : <FileText />}
          <code>{name}</code>
        </li>
      ))}
    </ul>
  );
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'office-pc';

function Approval({
  tool,
  command,
  device,
  note,
  safety,
}: {
  tool: string;
  command: string;
  device: string;
  note: string;
  // Why a safety check asks: the card then counts down, as one does in Auto approval.
  safety?: string;
}) {
  const t = useT();
  return (
    <div className="fig fig-approval" aria-hidden="true">
      <div className="fig-approval-title">
        <SquareTerminal />
        {t('session:toolState.approval')} <code>{tool}</code>
        <span className="fig-device">
          <Laptop />
          {device}
        </span>
      </div>
      <div className="fig-approval-card">
        <div className="fig-approval-copy">
          <Copy />
          {t('session:tool.copyInput')}
        </div>
        <code className="fig-approval-command">{command}</code>
        {safety && (
          <div className="fig-approval-safety">
            <ShieldAlert />
            <span>
              <b>{t('session:approval.safety')}</b>
              <small>{safety}</small>
            </span>
          </div>
        )}
        <div className="fig-approval-foot">
          {safety ? (
            <small className="fig-approval-countdown">
              <Timer />
              {t('session:approval.countdown', { time: '1:42' })}
              <u>{t('session:approval.hold')}</u>
            </small>
          ) : (
            <small>{note}</small>
          )}
          <span className="fig-pill">
            <X />
            {t('session:approval.deny')}
          </span>
          <span className="fig-pill solid">
            <Check />
            {t('session:approval.allow')}
          </span>
        </div>
      </div>
    </div>
  );
}

function DeviceMap({ here, others }: { here: string | null; others: string[] }) {
  const t = useT();
  const shown = others.slice(0, here ? 2 : 3);
  const more = others.length - shown.length;
  return (
    <div className="fig fig-map" aria-hidden="true">
      <div className="fig-map-server">
        <Server />
        <strong>{t('help:figures.map.server')}</strong>
        <small>{t('help:figures.map.serverNote')}</small>
      </div>
      <div className="fig-map-wire">
        <span>{t('help:figures.map.channel')}</span>
      </div>
      <div className="fig-map-devices">
        {here && (
          <div className="fig-map-device here">
            <Monitor />
            <span>
              <strong>{here}</strong>
              <small>{t('help:figures.map.hereNote')}</small>
            </span>
          </div>
        )}
        {shown.map((name) => (
          <div className="fig-map-device" key={name}>
            <Laptop />
            <span>
              <strong>{name}</strong>
              <small>{t('nav:online')}</small>
            </span>
          </div>
        ))}
        {more > 0 && (
          <div className="fig-map-device more">
            <Laptop />
            <span>
              <strong>{t('help:figures.map.more', { count: more })}</strong>
            </span>
          </div>
        )}
        {shown.length === 0 && (
          <div className="fig-map-device ghost">
            <Laptop />
            <span>
              <strong>{t('help:figures.anotherComputer')}</strong>
              <small>{t('help:figures.map.otherNote')}</small>
            </span>
          </div>
        )}
        <div className={`fig-map-device${here ? '' : ' here'}`}>
          <Smartphone />
          <span>
            <strong>
              {here ? t('help:figures.map.phone') : t('help:figures.map.thisBrowser')}
            </strong>
            <small>{t('help:figures.map.phoneNote')}</small>
          </span>
        </div>
      </div>
    </div>
  );
}

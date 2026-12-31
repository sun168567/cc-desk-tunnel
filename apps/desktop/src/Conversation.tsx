import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Bot,
  Brain,
  Check,
  ChevronRight,
  FilePen,
  FileText,
  FoldVertical,
  Globe,
  Image as ImageIcon,
  LoaderCircle,
  MessageSquare,
  CornerDownRight,
  PanelRight,
  Pencil,
  Plus,
  Search,
  SquareTerminal,
  Wrench,
  X,
  ShieldAlert,
  Timer,
} from 'lucide-react';
import type { Agents } from './Agents.tsx';
import { isWindowsPath } from '@cc-desk-tunnel/protocol';
import type { PlanMode, Session, SessionEvent } from '@cc-desk-tunnel/protocol';
import { localeOf, type T, useT } from './i18n.ts';
import { fileName, pieces } from './attachments.ts';
import { describe, duration, editCounts, isRunning, summarize } from './activity.ts';
import type { Category } from './activity.ts';
import type { HistoryState, TaskProgress } from './client.ts';
import { RunStatus, TaskLine } from './RunStatus.tsx';
import type { Clock } from './RunStatus.tsx';
import QuestionCard, { questionsOf } from './QuestionCard.tsx';
import PlanCard, { feedbackOf } from './PlanCard.tsx';
import type { PlanOutcome } from './PlanCard.tsx';
import { conversation, isPlan, planOf } from './transcript.ts';
import { usePrefs } from './prefs.ts';
import { firstLine } from './transcriptView.ts';
import type { Compact, Notice, TranscriptItem, Turn, Work } from './transcript.ts';
import { AskSelection, selectedPassage } from './AskSelection.tsx';
import { CopyButton, copyText } from './copy.tsx';
import { messageTime } from './messageTime.ts';
import TurnStats from './TurnStats.tsx';
import ConversationFind, {
  createFindStore,
  FindContext,
  useReveals,
  useSearching,
} from './ConversationFind.tsx';
import type { FindParts } from './ConversationFind.tsx';
import { IconButton, Menu, Modal } from './ui.tsx';
import { isMac } from './platform.ts';
import type { MenuItem, MenuPosition } from './ui.tsx';
import {
  elsewhereText,
  filesWhere,
  isPicture,
  LinkPlace,
  linkTarget,
  localPicture,
} from './links.ts';
import type { FilesWhere, Link, Place } from './links.ts';
import { followLink, linkMenu } from './linkActions.ts';
import { pictureUrl, toolPictures } from './pictures.ts';
import { useLineDiff } from './useLineDiff.ts';
import ToolInput, { Clipped } from './ToolInput.tsx';
import { inputFind, inputParts } from './toolInput.ts';
import { Picture, PictureDialog } from './Picture.tsx';
import { Rich } from './Rich.tsx';

type Tool = Extract<TranscriptItem, { kind: 'tool' }>;
// The service's time limit on a removal's approval (apps/server/src/approval-countdown.ts).
const COUNTDOWN_MS = 120_000;
type Text = Extract<TranscriptItem, { kind: 'user' | 'assistant' | 'thinking' }>;
// How the user decided on Claude's plan, beyond yes or no.
export type PlanReply = { mode?: PlanMode; edited?: string; feedback?: string };
// What the rows need from the session: the clock for running timers and how to answer an approval.
type Live = {
  // The folder of the session's project.
  root?: string;
  readOnly?: boolean;
  agentLink?: (tool: Tool, preview?: boolean) => ReactNode;
  now: number;
  busy: boolean;
  canApprove: (tool: Tool) => boolean;
  // This window has answered the approval and waits for the service to take it: a second press would be
  // a second answer.
  answered: (tool: Tool) => boolean;
  reply: (tool: Tool, allowed: boolean, answers?: Record<string, string>, plan?: PlanReply) => void;
  // How long until the service denies the approval unless someone answers it, and stopping that.
  countdown: (tool: Tool) => number | undefined;
  hold: (tool: Tool) => void;
  // The call belongs to the run going on now.
  current: (tool: Tool) => boolean;
  // The mode a plan approved is carried out in unless the user picks another.
  planMode: PlanMode;
  // The session asks about nothing, but for Claude Code's own safety checks.
  bypassing: boolean;
  // The foreground task a running call waits on, while this window may act on it: 'sent' once it has, until
  // the call returns.
  taskControl: (tool: Tool) => 'ready' | 'sent' | undefined;
  endTool: (tool: Tool) => void;
  backgroundTool: (tool: Tool) => void;
  // Absent while a fork cannot be made.
  edit?: (item: Text) => void;
};
const icons: Record<Category, typeof Wrench> = {
  command: SquareTerminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  web: Globe,
  agent: Bot,
  other: Wrench,
};

// What a find may look for in a call: its input, and its output as shown.
const toolParts = (tool: Tool, root?: string): FindParts => [
  ...inputFind(inputParts(tool.name, tool.input), tool.input, root),
  ['toolOutput', tool.output || tool.liveOutput],
];
// What a find may look for in the steps a fold holds.
const stepParts = (steps: Turn['steps'], root?: string): FindParts =>
  steps.flatMap((step): FindParts => {
    if (step.kind === 'work')
      return step.items.flatMap((item) =>
        item.kind === 'tool' ? toolParts(item, root) : [['thinking', item.text] as const],
      );
    if (step.kind === 'assistant' || step.kind === 'notice' || step.kind === 'note')
      return [['assistant', step.text]];
    return [];
  });

// A fold that the reader controls, except while something inside needs an answer, or may hold what is being found.
function Fold({
  className,
  preview,
  forced = false,
  find = [],
  summary,
  children,
}: {
  className: string;
  preview?: ReactNode;
  forced?: boolean;
  // What is inside, for a find to open the fold when it could be there.
  find?: FindParts;
  // Given whether the fold is open, for a heading that shows what the open fold would show twice.
  summary: React.ReactNode | ((shown: boolean) => React.ReactNode);
  children: () => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const found = useReveals(find);
  const shown = open || forced || found;
  return (
    <>
      <details className={className} open={shown}>
        <summary
          onClick={(event) => {
            event.preventDefault();
            if (!forced && !found) setOpen(!open);
          }}
        >
          <ChevronRight className="fold-chevron" />
          {typeof summary === 'function' ? summary(shown) : summary}
        </summary>
        {shown && children()}
      </details>
      {!shown && preview}
    </>
  );
}

// What a link leads to, beside it: shown while the pointer rests on the link, and after a click with what came of
// it (a note). It names the target and no more: a click, the key held and the menu are what links do anywhere.
// A path elsewhere also says where it is, briefly, marked when a click cannot show it (`files`: it can).
type LinkCard = {
  top: number;
  left: number;
  above: boolean;
  link: Link;
  note?: string;
  files?: boolean;
};

function LinkCardView({ card }: { card: LinkCard }) {
  const t = useT();
  const { link, note } = card;
  const target =
    link.kind === 'web'
      ? link.url
      : link.kind === 'path' && link.line
        ? `${link.path}:${link.line}`
        : link.path;
  const where = link.kind === 'elsewhere' && link.reason !== 'away' ? link : null;
  const shown = !!where && !!card.files && !!filesWhere(where);
  return (
    <div
      className={`link-card${card.above ? ' above' : ''}`}
      role="tooltip"
      style={{ top: card.top, left: card.left }}
    >
      <span className="link-card-target">{target}</span>
      {note ? (
        <strong>{note}</strong>
      ) : (
        where && (
          <small className={shown ? undefined : 'link-card-warn'}>{elsewhereText(t, where)}</small>
        )
      )}
    </div>
  );
}

// The key held to open a web link at once: ⌘ on a Mac, in the desktop client or a browser, Ctrl elsewhere.
const commandKey =
  isMac || (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform));

// A web address is left for only when asked twice: a reply's link may read as one place and lead to another, so a
// plain click shows the whole address first. The address is as the browser will take it, so a look-alike name shows
// as the xn-- it really is.
function LeaveDialog({ url, open, close }: { url: string; open: () => void; close: () => void }) {
  const t = useT();
  return (
    <Modal title={t('session:link.leaveTitle')} onClose={close}>
      <p className="leave-lead">
        {url.startsWith('mailto:') ? t('session:link.leaveMail') : t('session:link.leaveWeb')}
      </p>
      <p className="leave-url">{url}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>
          {t('common:cancel')}
        </button>
        <button
          type="button"
          className="button primary"
          onClick={() => {
            close();
            open();
          }}
        >
          {t('session:link.open')}
        </button>
      </div>
    </Modal>
  );
}

// What may be done with the task a running call waits on, in the call's line or in the heading of its shut group.
function TaskActions({
  tool,
  control,
  live,
}: {
  tool: Tool;
  control: 'ready' | 'sent';
  live: Live;
}) {
  const t = useT();
  return (
    <span className="tool-task-actions">
      <button
        type="button"
        className="button"
        disabled={control === 'sent' || live.busy}
        title={t('session:tool.backgroundHint')}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          live.backgroundTool(tool);
        }}
      >
        {t('session:tool.background')}
      </button>
      <button
        type="button"
        className="button"
        disabled={control === 'sent' || live.busy}
        title={t('session:tool.endHint')}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          live.endTool(tool);
        }}
      >
        {t('session:tool.end')}
      </button>
    </span>
  );
}

// A countdown as minutes and seconds, rounded up: it reads 0:00 only once it has run out.
const minutes = (ms: number) => {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

// What a call gave back; `children` stand before it.
function ToolOutput({ text, children }: { text: string; children?: ReactNode }) {
  const t = useT();
  return (
    <div className="tool-result">
      <span className="tool-copy">
        <CopyButton text={text} label={t('session:tool.copyOutput')} />
      </span>
      <Clipped find={[['toolOutput', text]]}>
        <pre className="tool-output" data-search-content="toolOutput">
          {children}
          {text}
        </pre>
      </Clipped>
    </div>
  );
}

function ToolRow({ tool, active, live }: { tool: Tool; active: boolean; live: Live }) {
  const t = useT();
  const { category, verb, subject, prose, running, failed } = describe(t, tool, active);
  const compare = useLineDiff(category === 'edit');
  const counts = useMemo(
    () => (compare ? editCounts(tool, compare.lineCounts) : null),
    [compare, tool.name, tool.input],
  );
  const Icon = icons[category];
  const pictures = useMemo(() => (tool.output ? toolPictures(tool.output) : null), [tool.output]);
  const approval = live.canApprove(tool);
  const countdown = approval ? live.countdown(tool) : undefined;
  const control = live.taskControl(tool);
  // A question Claude asks is answered, not allowed or denied.
  const questions = tool.name === 'AskUserQuestion' ? questionsOf(tool.input) : null;
  if (approval && questions)
    return (
      <QuestionCard
        questions={questions}
        busy={live.busy || live.answered(tool)}
        answer={(answers) => live.reply(tool, true, answers)}
        skip={() => live.reply(tool, false)}
      />
    );
  return (
    <Fold
      className={`tool ${failed ? 'failed' : ''}`}
      forced={approval}
      find={toolParts(tool, live.root)}
      summary={
        <span className="tool-heading">
          {running ? <LoaderCircle className="spinning" /> : <Icon />}
          {/* Asked here, the question is in the buttons and the group's heading: the line says what it is about. */}
          {!approval && <span className="tool-verb">{verb}</span>}
          <span
            className={`tool-subject${prose ? ' prose' : ''}`}
            title={subject}
            data-search-content={prose ? 'toolInput' : undefined}
          >
            {subject}
          </span>
          {category === 'agent' && live.agentLink?.(tool)}
          {pictures && (
            <ImageIcon className="tool-picture-mark" aria-label={t('session:tool.hasPictures')} />
          )}
          {counts && (
            <span className="tool-diff">
              <ins>+{counts.added}</ins>
              {counts.removed !== undefined && <del>−{counts.removed}</del>}
            </span>
          )}
          <span className="tool-time">
            {tool.target === 'Windows (simulation)' && `${t('session:simulated')} · `}
            {tool.endedAt
              ? duration(t, tool.at, tool.endedAt)
              : running && duration(t, tool.at, live.now)}
          </span>
          {control && <TaskActions tool={tool} control={control} live={live} />}
        </span>
      }
    >
      {() => (
        <div className="tool-detail">
          <ToolInput name={tool.name} input={tool.input} root={live.root} deciding={approval} />
          {tool.liveOutput && !tool.output && (
            <pre className="tool-output" data-search-content="toolOutput">
              {tool.liveOutput}
            </pre>
          )}
          {pictures ? (
            <>
              {pictures.text && <ToolOutput text={pictures.text} />}
              <div className="tool-pictures">
                {pictures.pictures.map((picture, index) => (
                  <Picture
                    key={index}
                    src={pictureUrl(picture)}
                    alt={t('session:tool.picture', { n: index + 1 })}
                  />
                ))}
              </div>
            </>
          ) : (
            tool.output && (
              <ToolOutput text={tool.output}>
                {/* The program's own words, not the command's: not found by a search of its output. */}
                {tool.exitCode !== null && tool.exitCode !== undefined && (
                  <span data-search-ignore>
                    {`${t('session:tool.exitCode', { code: tool.exitCode })}\n`}
                  </span>
                )}
              </ToolOutput>
            )
          )}
          {approval && (tool.safetyCheck || tool.approvalReason) && (
            <div
              className="approval-reason"
              role="note"
              title={tool.safetyCheck ? t('session:approval.safetyHint') : undefined}
            >
              <ShieldAlert />
              <span>
                {tool.safetyCheck && (
                  <b>
                    {t('session:approval.safety')}
                    {live.bypassing && (
                      <i className="approval-tag">{t('session:approval.evenBypassing')}</i>
                    )}
                  </b>
                )}
                {tool.approvalReason && <small>{tool.approvalReason}</small>}
              </span>
            </div>
          )}
          {approval && (
            <div className="approval-actions">
              {countdown !== undefined && (
                <span className="approval-countdown" role="timer">
                  <Timer />
                  {t('session:approval.countdown', { time: minutes(countdown) })}
                  <button
                    type="button"
                    className="link-button"
                    title={t('session:approval.holdHint')}
                    disabled={live.busy || live.answered(tool)}
                    onClick={() => live.hold(tool)}
                  >
                    {t('session:approval.hold')}
                  </button>
                </span>
              )}
              <button
                type="button"
                className="button secondary"
                disabled={live.busy || live.answered(tool)}
                onClick={() => live.reply(tool, false)}
              >
                <X />
                {t('session:approval.deny')}
              </button>
              <button
                type="button"
                className="button primary"
                disabled={live.busy || live.answered(tool)}
                onClick={() => live.reply(tool, true)}
              >
                <Check />
                {t('session:approval.allow')}
              </button>
            </div>
          )}
        </div>
      )}
    </Fold>
  );
}

// The calls and thoughts of a run, one under another.
function WorkItems({
  work,
  active,
  live,
  preview,
}: {
  work: Work;
  active: boolean;
  live: Live;
  preview?: boolean;
}) {
  const t = useT();
  return (
    <>
      {work.items.map((item) =>
        item.kind === 'tool' ? (
          <ToolRow key={item.id} tool={item} active={active} live={live} />
        ) : (
          <Fold
            key={item.id}
            className="tool thinking-block"
            find={[['thinking', item.text]]}
            summary={
              <span className="tool-heading">
                <Brain />
                <span className="tool-verb">{t('session:tool.thinking')}</span>
                {preview && <span className="thinking-preview">{firstLine(item.text)}</span>}
              </span>
            }
          >
            {() => (
              <div className="message-content tool-detail" data-search-content="thinking">
                <Rich text={item.text} />
              </div>
            )}
          </Fold>
        ),
      )}
    </>
  );
}

// Keep delegations discoverable even when the reader folds the process or a group of calls.
function agentPreview(steps: Turn['steps'], live: Live) {
  const links = steps.flatMap((step) =>
    step.kind === 'work'
      ? step.items.flatMap((item) => {
          if (item.kind !== 'tool' || !['Agent', 'Task'].includes(item.name)) return [];
          const link = live.agentLink?.(item, true);
          return link ? [link] : [];
        })
      : [],
  );
  return links.length ? <AgentPreview links={links} /> : null;
}
function AgentPreview({ links }: { links: ReactNode[] }) {
  const t = useT();
  const [full, setFull] = useState(false);
  return (
    <div className="agent-calls">
      {full ? links : links.slice(0, 3)}
      {links.length > 3 && (
        <button type="button" className="project-more" onClick={() => setFull(!full)}>
          {full ? t('common:collapse') : t('nav:showMore', { count: links.length - 3 })}
        </button>
      )}
    </div>
  );
}

function WorkGroup({
  work,
  active,
  over,
  latest,
  live,
}: {
  work: Work;
  active: boolean;
  // The turn is over and folded: nothing joins the group any more.
  over: boolean;
  latest: boolean;
  live: Live;
}) {
  const t = useT();
  const { label, trouble, waiting, running, started, ended } = summarize(t, work, active, latest);
  // The one call of the group waited on in the foreground can be acted on without opening it; several are acted on
  // in their own lines.
  const controlled = work.items.filter(
    (item): item is Tool => item.kind === 'tool' && !!live.taskControl(item),
  );
  const control = controlled.length === 1 ? live.taskControl(controlled[0]) : undefined;
  // A group of one is the one. While the turn goes on it stays a group: the next step would fold away what is being read.
  if (over && work.items.length === 1)
    return (
      <div className="work-flat">
        <WorkItems work={work} active={active} live={live} />
        {agentPreview([work], live)}
      </div>
    );
  return (
    <Fold
      className="work"
      preview={agentPreview([work], live)}
      forced={waiting}
      find={stepParts([work], live.root)}
      summary={(shown) => (
        <span className="work-heading">
          {running && <LoaderCircle className="spinning" />}
          <span role={waiting ? 'status' : undefined}>
            {trouble && <b className="work-failed">{trouble}</b>}
            {trouble && label && ' · '}
            {label}
          </span>
          {!waiting && (ended || running) && (
            <small>{duration(t, started, ended && !running ? ended : live.now)}</small>
          )}
          {control && !shown && <TaskActions tool={controlled[0]} control={control} live={live} />}
        </span>
      )}
    >
      {() => <WorkItems work={work} active={active} live={live} />}
    </Fold>
  );
}

// No message has a heading; what belongs to it is in a line under it, shown while the pointer is over the message. Under
// a question: how it was delivered, its time, editing and copy, at the right like the question. Under the reply that
// closes a turn: copy, the turn's figures and the time, always shown on the latest. Replies said along the way have
// nothing under them. A delivery that did not plainly arrive stays in sight. Replies of the simulated service keep the
// heading, which says they are not real.
// A file put in a question, where it stands in the words, as it stood in the box. A picture on this computer shows
// small and opens whole; any other file, or a picture that cannot be shown here, is a link to it by name, with the
// conversation's link menu and the card that tells where it leads.
function FileInText({ path }: { path: string }) {
  const place = useContext(LinkPlace);
  const [broken, setBroken] = useState(false);
  const [open, setOpen] = useState(false);
  if (!broken && isPicture(path) && linkTarget(path, place)?.kind === 'path')
    return (
      <>
        <button
          type="button"
          className="path-chip"
          title={path}
          data-link={path}
          onClick={() => setOpen(true)}
        >
          <img src={localPicture(path)} alt="" onError={() => setBroken(true)} />
          <span className="path-chip-name">{fileName(path)}</span>
        </button>
        {open && (
          <PictureDialog
            src={localPicture(path)}
            alt={fileName(path)}
            onClose={() => setOpen(false)}
          />
        )}
      </>
    );
  return (
    <a className="path-chip file" href={path} data-link={path}>
      <span className="path-chip-name">{fileName(path)}</span>
    </a>
  );
}

// A question as it was sent; the files in it are shown as files (see attachments.ts).
function Question({ text }: { text: string }) {
  const place = useContext(LinkPlace);
  const windows = isWindowsPath(place?.projectPath ?? 'C:\\');
  const parts = useMemo(() => pieces(text, windows), [text, windows]);
  return (
    <p>
      {parts.map((piece, index) =>
        'path' in piece ? <FileInText key={index} path={piece.path} /> : piece.text,
      )}
    </p>
  );
}

function Message({
  item,
  native,
  edit,
  footer,
  closing = false,
  latest = false,
  joined = false,
}: {
  item: Text;
  native: boolean;
  edit?: (item: Text) => void;
  footer?: ReactNode;
  closing?: boolean;
  latest?: boolean;
  // A question put in while the run went on.
  joined?: boolean;
}) {
  const t = useT();
  const time = messageTime(t, item.kind === 'assistant' ? (item.doneAt ?? item.at) : item.at);
  const user = item.kind === 'user';
  const stamp = time && (
    <time className="message-time" dateTime={item.at} title={time.full}>
      {time.short}
    </time>
  );
  return (
    <article className={`message ${item.kind}${latest ? ' latest' : ''}${joined ? ' joined' : ''}`}>
      {!user && !native && (
        <div className="message-label">
          CC Desk Tunnel
          <span>{t('session:simulated')}</span>
          {stamp}
          <CopyButton text={item.text} />
        </div>
      )}
      <div
        className="message-content"
        data-search-content={user ? 'user' : 'assistant'}
        data-copy-text={item.text}
      >
        {user ? <Question text={item.text} /> : <Rich key={item.id} text={item.text} />}
      </div>
      {user && (
        <div className="message-footer">
          {item.terminal && (
            <span className="message-delivery" title={t('session:message.terminalHint')}>
              {t('session:message.terminal')}
            </span>
          )}
          {(item.delivery === 'not_sent' || item.delivery === 'unconfirmed') && (
            <span className="message-delivery unsettled">
              {t(`session:delivery.${item.delivery}`)}
            </span>
          )}
          {stamp}
          {edit && (
            <button
              type="button"
              className="message-action"
              aria-label={t('session:message.edit')}
              title={
                item.delivery === 'not_sent'
                  ? t('session:message.editUnsent')
                  : t('session:message.editFork')
              }
              onClick={() => edit(item)}
            >
              <Pencil />
            </button>
          )}
          <CopyButton text={item.text} />
        </div>
      )}
      {!user && native && closing && (
        <div className="message-footer">
          <CopyButton text={item.text} />
          {footer}
          {stamp}
        </div>
      )}
    </article>
  );
}

// Messages sent while Claude works, waiting for its next step to take them: below the conversation, lighter, as
// Claude Code shows the ones it queued, until Claude has them and they take their place in it.
function PendingMessages({
  messages,
  now,
  takeBack,
}: {
  messages: { id: string; text: string }[];
  now?: { sent: boolean; run: () => void };
  takeBack?: () => void;
}) {
  const t = useT();
  // What the lighter colour means is said on hover, as are the buttons.
  return (
    <div className="pending-messages">
      {messages.map((message) => (
        <article
          key={message.id}
          className="message user joined pending"
          title={t('session:pending.state')}
        >
          <div className="message-content" data-search-content="user" data-copy-text={message.text}>
            <Question text={message.text} />
          </div>
        </article>
      ))}
      {(now || takeBack) && (
        <div className="message-footer pending-footer">
          {now && (
            <button
              type="button"
              className="message-action"
              aria-label={t('session:pending.now')}
              title={t('session:pending.nowHint')}
              disabled={now.sent}
              onClick={now.run}
            >
              <ArrowUp />
            </button>
          )}
          {takeBack && (
            <button
              type="button"
              className="message-action"
              aria-label={t('session:pending.edit')}
              title={t('session:pending.editHint')}
              onClick={takeBack}
            >
              <Pencil />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// A compaction of the context, in its place among the steps: under way with its timer, then what it compacted.
function CompactMark({ item, active, now }: { item: Compact; active: boolean; now: number }) {
  const t = useT();
  const running = active && !item.endedAt;
  const timed = running || (item.endedAt && item.endedAt !== item.at);
  return (
    <div className={`compact-mark${running ? ' running' : ''}`} role="status">
      <span>
        {running ? <LoaderCircle className="spinning" /> : <FoldVertical />}
        {running
          ? t('session:compact.running')
          : !item.endedAt
            ? t('session:compact.unfinished')
            : item.trigger === 'auto'
              ? t('session:compact.auto')
              : t('session:compact.done')}
        {item.previousTokens != null &&
          ` · ${t('session:compact.before', { tokens: item.previousTokens.toLocaleString(localeOf(t)) })}`}
        {timed && ` · ${duration(t, item.at, item.endedAt ?? now)}`}
      </span>
    </div>
  );
}

function NoticeLine({ item }: { item: Notice }) {
  const error = item.kind === 'notice' && item.error;
  return (
    <div
      className={`run-notice ${error ? 'failed' : ''}`}
      role={error ? 'alert' : 'status'}
      data-search-content="assistant"
    >
      {item.text}
    </div>
  );
}

// How long a turn took, without the time it stood stopped before it was taken up again.
const spent = (t: T, turn: Turn) =>
  duration(t, turn.startedAt, Date.parse(turn.endedAt!) - turn.pausedMs);

// Claude's plan in its place in the turn. One whose input carries no plan is shown as any other call.
function PlanStep({ tool, live, folded }: { tool: Tool; live: Live; folded?: boolean }) {
  const found = planOf(tool.input);
  if (!found)
    return (
      <div className="work-flat">
        <ToolRow tool={tool} active={live.current(tool)} live={live} />
      </div>
    );
  const approvable = live.canApprove(tool);
  const outcome: PlanOutcome | undefined = approvable
    ? undefined
    : tool.state === 'denied'
      ? { kind: 'returned', feedback: feedbackOf(tool.output) }
      : tool.state === 'running' || tool.state === 'completed'
        ? { kind: 'approved', mode: tool.mode, edited: tool.edited }
        : live.current(tool) && !tool.endedAt
          ? { kind: 'waiting' }
          : { kind: 'open' };
  return (
    <PlanCard
      key={tool.input}
      plan={found.plan}
      file={found.file}
      outcome={outcome}
      folded={folded}
      decide={
        approvable
          ? {
              busy: live.busy || live.answered(tool),
              mode: live.planMode,
              approve: (mode, edited) =>
                live.reply(tool, true, undefined, { mode, ...(edited ? { edited } : {}) }),
              keepPlanning: (feedback) =>
                live.reply(tool, false, undefined, feedback ? { feedback } : undefined),
            }
          : undefined
      }
    />
  );
}

function TurnView({
  turn,
  native,
  live,
  latest,
}: {
  turn: Turn;
  native: boolean;
  live: Live;
  latest: boolean;
}) {
  const t = useT();
  const active = !turn.endedAt;
  const expanded = usePrefs().view.mode === 'expanded' || live.readOnly;
  const notes = turn.steps.filter((step) => step.kind === 'assistant').length;
  // A turn of nothing but a compaction, as /compact makes, has nothing to fold away.
  const folds = turn.steps.some((step) => step.kind === 'work' || step.kind === 'assistant');
  const folded = !turn.open && !expanded && folds;
  // The folded line says that a turn was stopped; a notice of only that would say it again.
  const notices =
    folded && turn.outcome === 'cancelled'
      ? turn.notices.filter((item) => item.text !== t('session:note.stopped'))
      : turn.notices;
  // A turn that is over keeps its plans in view, folded to their heading, outside the steps folded away.
  const plans = turn.steps.filter((step): step is Tool => isPlan(step));
  const steps = (over = false) =>
    turn.steps.map((step, index) =>
      step.kind === 'tool' ? (
        !over && <PlanStep key={step.id} tool={step} live={live} />
      ) : step.kind === 'compact' ? (
        <CompactMark key={step.id} item={step} active={active} now={live.now} />
      ) : step.kind === 'notice' || step.kind === 'note' ? (
        <NoticeLine key={step.id} item={step} />
      ) : step.kind === 'work' ? (
        expanded ? (
          <div key={step.id} className="work-flat">
            <WorkItems work={step} active={active} live={live} preview />
          </div>
        ) : (
          <WorkGroup
            key={step.id}
            work={step}
            active={active}
            over={over}
            latest={index === turn.steps.length - 1}
            live={live}
          />
        )
      ) : (
        <Message key={step.id} item={step} native={native} />
      ),
    );
  return (
    <>
      {/* "Continue" without the turn it takes up, which is on an earlier page, shows nothing for itself. */}
      {turn.question && !turn.question.continued && (
        <Message
          item={turn.question}
          native={native}
          edit={turn.joined ? undefined : live.edit}
          joined={turn.joined}
        />
      )}
      {!folded
        ? steps()
        : turn.steps.length > 0 && (
            <>
              <Fold
                className="turn-process"
                preview={agentPreview(turn.steps, live)}
                find={stepParts(turn.steps, live.root)}
                summary={
                  <span className={turn.outcome}>
                    {[
                      ...(turn.outcome ? [t(`session:turn.${turn.outcome}`)] : []),
                      t('session:turn.spent', { span: spent(t, turn) }),
                      ...(turn.tools > 0 ? [t('session:turn.steps', { count: turn.tools })] : []),
                      ...(notes > 0 ? [t('session:turn.notes', { count: notes })] : []),
                    ].join(' · ')}
                  </span>
                }
              >
                {() => steps(true)}
              </Fold>
              {plans.map((plan) => (
                <PlanStep key={plan.id} tool={plan} live={live} folded />
              ))}
            </>
          )}
      {turn.answer ? (
        <Message
          item={turn.answer}
          native={native}
          closing
          latest={latest}
          footer={turn.stats && <TurnStats stats={turn.stats} />}
        />
      ) : (
        turn.stats &&
        turn.endedAt && (
          <div className={`message assistant${latest ? ' latest' : ''}`}>
            <div className="message-footer">
              <TurnStats stats={turn.stats} />
            </div>
          </div>
        )
      )}
      {notices.map((item) => (
        <NoticeLine key={item.id} item={item} />
      ))}
    </>
  );
}

export default function Conversation({
  agents,
  reading,
  readOnly,
  session,
  events,
  history,
  connected,
  native,
  ownsRun,
  clock,
  progress,
  busy,
  newSession,
  loadEarlier,
  replyApproval,
  holdApproval,
  stopTask,
  backgroundTask,
  stop,
  terminalControl,
  edit,
  pending = [],
  takeBack,
  findRequest,
  here,
  hosts,
  openInFiles,
  suggestions,
  suggest,
  ask,
  moreExamples,
}: {
  agents?: Agents;
  reading?: { top?: number };
  readOnly?: boolean;
  session: Session | undefined;
  // This window can open the files of the session's project: a desktop on the computer they are on.
  here: boolean;
  events: SessionEvent[];
  // Sent while Claude works and not taken yet (see `pendingMessages`), and taking them back into the input box.
  pending?: { id: string; text: string }[];
  takeBack?: () => void;
  history: HistoryState | undefined;
  connected: boolean;
  native: boolean;
  ownsRun: boolean;
  busy: boolean;
  newSession: () => void;
  loadEarlier: () => Promise<void>;
  // What an empty session offers to say first; one picked goes into the input box.
  suggestions?: string[];
  suggest?: (text: string) => void;
  // Quotes a passage in the message being written; absent where there is none to quote it in.
  ask?: (text: string) => void;
  moreExamples?: () => void;
  findRequest: number;
  // Ends one background task of the run, or the run with all of them.
  stopTask: (taskId: string) => void;
  // Sends the foreground task a call waits on to the background.
  backgroundTask: (...toolIds: string[]) => void;
  stop: () => void;
  terminalControl?: ReactNode;
  replyApproval: (
    runId: string,
    approvalId: string,
    allowed: boolean,
    answers?: Record<string, string>,
    plan?: PlanReply,
    // Whether the answer reached the service.
  ) => Promise<boolean>;
  holdApproval: (runId: string, approvalId: string) => void;
  edit?: (messageId: string, text: string, deliveryStatus?: Text['delivery']) => void;
  clock: Clock;
  // What the session's background tasks last said of themselves, by task.
  progress: Record<string, TaskProgress> | undefined;
  // Which computer a host before a path in a reply is (see links.ts).
  hosts?: Place['host'];
  // Shows a path in the file panel: one on this computer (`here`), the session's, the service's or another's, at
  // its line or range; `at` is where it was clicked, for a choice of computers to be offered there.
  openInFiles?: (
    path: string,
    where: FilesWhere,
    line?: number,
    endLine?: number,
    at?: { x: number; y: number },
  ) => void;
}) {
  const t = useT();
  const hidden = useMemo(() => new Set(pending.map((message) => message.id)), [pending]);
  const turns = useMemo(() => conversation(events, t, hidden), [events, t, hidden]);
  const shownSession = useRef(session?.id);
  shownSession.current = session?.id;
  // A compaction under way counts its time in its own line, as a tool does.
  const steps = turns.at(-1)?.steps ?? [];
  const calls = steps.flatMap((step) =>
    step.kind === 'work' ? step.items : step.kind === 'tool' ? [step] : [],
  );
  const toolAtWork =
    steps.some((step) => step.kind === 'compact' && !step.endedAt) ||
    calls.some((item) => item.kind === 'tool' && item.state === 'running');
  const asked = calls.some((item) => item.kind === 'tool' && item.state === 'approval');
  // The line above says what Claude is doing: a tool or a compaction at work, or a group of thoughts alone.
  const expanded = usePrefs().view.mode === 'expanded' || readOnly;
  const lastStep = steps.at(-1);
  const told =
    toolAtWork ||
    calls.some((item) => item.kind === 'tool' && isRunning(item)) ||
    (!expanded &&
      lastStep?.kind === 'work' &&
      lastStep.items.every((item) => item.kind !== 'tool'));
  // A task has been waited for since the run first listed it.
  const listedAt = (taskId: string) =>
    Date.parse(
      events.find(
        (event) =>
          event.runId === session?.activeRun?.id &&
          event.payload.type === 'native.tasks' &&
          event.payload.tasks.some((task) => task.id === taskId),
      )?.createdAt ?? '',
    ) || clock.now();
  const background = session?.activeRun?.waiting === 'background';
  const tasks = useMemo(() => {
    const last = events.findLast(
      (event) => event.payload.type === 'native.tasks' && event.runId === session?.activeRun?.id,
    )?.payload;
    return last?.type === 'native.tasks' ? last.tasks : [];
  }, [events, session?.activeRun?.id]);
  const [findOpen, setFindOpen] = useState(false);
  const [findStore] = useState(createFindStore);
  const [loadError, setLoadError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [contextMenu, setContextMenu] = useState<
    (MenuPosition & { heading?: string; items: MenuItem[] }) | null
  >(null);
  // Only the desktop opens files; a page in a browser may still count as on the computer for its runs.
  const place = useMemo(
    () =>
      session
        ? {
            projectPath: session.projectPath,
            here: here && !!window.desktop,
            browser: !window.desktop,
            host: hosts,
          }
        : null,
    [session?.projectPath, here, hosts],
  );
  const [linkCard, setLinkCard] = useState<LinkCard | null>(null);
  // The web address a plain click asks about.
  const [leaving, setLeaving] = useState<string | null>(null);
  const resting = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showLink = (element: Element, link: Link, note?: string) => {
    const box = element.getBoundingClientRect();
    const above = box.bottom + 110 > innerHeight;
    setLinkCard({
      files: !!openInFiles,
      top: above ? box.top - 6 : box.bottom + 6,
      left: Math.max(8, Math.min(box.left, innerWidth - 368)),
      above,
      link,
      note,
    });
  };
  const transcriptRoot = useRef<HTMLDivElement>(null);
  const lastFindRequest = useRef(findRequest);
  const searching = useSearching(findStore);
  const openFind = () => setFindOpen(true);
  useEffect(() => {
    setFindOpen(false);
    setLoadError('');
    setContextMenu(null);
    setCopyStatus('');
    setLinkCard(null);
    setLeaving(null);
  }, [session?.id]);
  // What came of a click stays a while, then goes.
  useEffect(() => {
    if (!linkCard?.note) return;
    const timer = setTimeout(() => setLinkCard(null), 4000);
    return () => clearTimeout(timer);
  }, [linkCard]);
  useEffect(() => {
    if (!copyStatus) return;
    // Longer words, such as why a link did not open, stay longer.
    const timer = setTimeout(() => setCopyStatus(''), Math.max(2000, copyStatus.length * 150));
    return () => clearTimeout(timer);
  }, [copyStatus]);
  useEffect(() => {
    if (!agents?.active && findRequest !== lastFindRequest.current) openFind();
    lastFindRequest.current = findRequest;
  }, [findRequest]);
  // Running timers tick once a second, and only while something runs and is heard of.
  const [now, setNow] = useState(Date.now);
  const running = !!session?.activeRun || !!(readOnly && turns.length && !turns.at(-1)?.endedAt);
  useEffect(() => {
    if (!running || !connected) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, connected]);
  // Approvals answered from here, until the service has them; one it refused can be answered again. The
  // ref stops a second press before the page has drawn the first; the state greys the buttons out.
  const answering = useRef(new Set<string>());
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  // A press on a task's buttons holds them until the call returns; should nothing come of it, they are offered again.
  const [taskSent, setTaskSent] = useState<ReadonlySet<string>>(new Set());
  const sendTask = (toolId: string) => {
    setTaskSent((value) => new Set(value).add(toolId));
    setTimeout(
      () =>
        setTaskSent((value) => {
          const rest = new Set(value);
          rest.delete(toolId);
          return rest;
        }),
      5000,
    );
  };
  const foreground = (tool: Tool) =>
    connected && ownsRun && session?.activeRun?.id === tool.runId && !!tool.taskId && !tool.endedAt;
  const backgroundTools = (tools: Tool[]) => {
    for (const tool of tools) sendTask(tool.id);
    backgroundTask(...tools.map((tool) => tool.id));
  };
  const agentLink = (id: string, byTool: boolean, text?: string, preview = false) => {
    const agent = byTool ? agents?.byTool.get(id) : agents?.byId.get(id);
    if (!agent || !agents || !session) return text;
    return (
      <button
        key={agent.agentId}
        type="button"
        className="agent-link"
        title={agent.description}
        data-agent-id={agent.agentId}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          agents.open(session.id, agent);
        }}
      >
        {preview ? (
          <>
            <Bot />
            <span>{agent.description || agent.agentType || t('session:agent.open')}</span>
          </>
        ) : (
          (text ?? t('session:agent.open'))
        )}
        <ChevronRight />
      </button>
    );
  };
  const live: Live = {
    root: session?.projectPath,
    readOnly,
    agentLink: (tool, preview) => agentLink(tool.id, true, undefined, preview),
    now,
    busy,
    answered: (tool) => !!tool.approvalId && answered.has(tool.approvalId),
    canApprove: (tool) =>
      connected &&
      ownsRun &&
      session?.activeRun?.id === tool.runId &&
      !tool.resolved &&
      !!tool.approvalId,
    current: (tool) => session?.activeRun?.id === tool.runId,
    planMode: session?.modeBeforePlan ?? 'auto',
    bypassing: session?.permissionMode === 'bypassPermissions',
    reply: (tool, allowed, answers, plan) => {
      const id = tool.approvalId!;
      if (answering.current.has(id)) return;
      answering.current.add(id);
      setAnswered((value) => new Set(value).add(id));
      void replyApproval(tool.runId, id, allowed, answers, plan).then((sent) => {
        if (sent) return;
        answering.current.delete(id);
        setAnswered((value) => {
          const rest = new Set(value);
          rest.delete(id);
          return rest;
        });
      });
    },
    edit: edit && !running ? (item) => edit(item.id, item.text, item.delivery) : undefined,
    taskControl: (tool) =>
      foreground(tool) &&
      // A command over in a moment is not worth buttons that would flash.
      now - Date.parse(tool.at) >= 3000
        ? taskSent.has(tool.id)
          ? 'sent'
          : 'ready'
        : undefined,
    endTool: (tool) => {
      sendTask(tool.id);
      stopTask(tool.taskId!);
    },
    backgroundTool: (tool) => backgroundTools([tool]),
    // The service's clock, which set the deadline; never more than the time limit, should the clocks disagree.
    countdown: (tool) =>
      tool.deadline
        ? Math.min(COUNTDOWN_MS, Math.max(0, Date.parse(tool.deadline) - clock.now()))
        : undefined,
    hold: (tool) => holdApproval(tool.runId, tool.approvalId!),
  };
  // A parallel command left in the foreground would still block the next model request.
  // Target only the tasks shown for this turn, even if the request arrives after it ends.
  const waitedOn = pending.length
    ? calls.filter((item): item is Tool => item.kind === 'tool' && foreground(item))
    : [];
  const ready = waitedOn.filter((tool) => !taskSent.has(tool.id));
  const sendNow = waitedOn.length
    ? {
        sent: !ready.length,
        run: () => backgroundTools(ready),
      }
    : undefined;
  const scroll = useRef<HTMLDivElement>(null);
  const pullStart = useRef<{ x: number; y: number } | null>(null);
  // A long press by finger keeps the system's own selection and copy: with our menu open its handles could not
  // widen the one word it picks.
  const touched = useRef(false);
  // The view follows new output until the reader moves up from the end, and again once they come back down to it.
  const follow = useRef(true);
  const covered = !!agents?.active;
  // Shown while not following, as the way back to the end.
  const [away, setAway] = useState(false);
  // Earlier history is inserted above; the anchor keeps the lines being read where they were.
  const prependAnchor = useRef<{ sessionId: string; height: number; top: number } | null>(null);
  const lastTop = useRef(0);
  // What the view moved by itself is not the reader's: the next scroll event compares with where it was put.
  const toEnd = () => {
    if (!scroll.current) return;
    scroll.current.scrollTo(0, scroll.current.scrollHeight);
    lastTop.current = scroll.current.scrollTop;
  };
  const fromEnd = (box: HTMLElement) => box.scrollHeight - box.scrollTop - box.clientHeight;
  const leave = () => {
    follow.current = false;
    setAway(true);
  };
  const rejoin = () => {
    follow.current = true;
    setAway(false);
  };
  // Whether the page came; a find looking back stops when it did not.
  const loadMore = async () => {
    if (!session || !connected || !history?.hasEarlier || history.loadingEarlier || history.loading)
      return false;
    setLoadError('');
    if (scroll.current)
      prependAnchor.current = {
        sessionId: session.id,
        height: scroll.current.scrollHeight,
        top: scroll.current.scrollTop,
      };
    try {
      await loadEarlier();
      return true;
    } catch (error) {
      if (shownSession.current !== session.id) return false;
      if (error instanceof Error && error.name === 'AbortError') return false;
      setLoadError(
        error instanceof Error && error.message
          ? error.message
          : t('session:history.earlierFailed'),
      );
      return false;
    }
  };
  useLayoutEffect(() => {
    prependAnchor.current = null;
    setLoadError('');
    const box = scroll.current;
    const root = transcriptRoot.current;
    let pending = reading?.top;
    let observer: ResizeObserver | undefined;
    if (reading && pending !== undefined && box && root) {
      // Markdown can leave the first layout shorter than the saved offset.
      // Stop retrying once the offset fits, or as soon as the reader scrolls.
      leave();
      const restore = () => {
        if (pending === undefined || box.scrollHeight - box.clientHeight < pending) return;
        box.scrollTop = pending;
        lastTop.current = box.scrollTop;
        cancel();
      };
      const cancel = () => {
        pending = undefined;
        observer?.disconnect();
        box.removeEventListener('scroll', cancel);
      };
      observer = new ResizeObserver(restore);
      observer.observe(root);
      box.addEventListener('scroll', cancel);
      restore();
      return () => {
        reading.top = follow.current ? undefined : (pending ?? box.scrollTop);
        cancel();
      };
    }
    rejoin();
    toEnd();
    if (reading && box)
      return () => {
        reading.top = follow.current ? undefined : box.scrollTop;
      };
  }, [session?.id, reading]);
  useLayoutEffect(() => {
    // The approval banner is an explicit jump to the pending decision. Ordinary Back
    // keeps the reader's place, or catches up if they were already following the end.
    if (!covered && agents?.approvalJump.current) {
      agents.approvalJump.current = false;
      rejoin();
      toEnd();
      return;
    }
    const anchor = prependAnchor.current;
    if (anchor && anchor.sessionId === session?.id && !history?.loadingEarlier && scroll.current) {
      scroll.current.scrollTop = anchor.top + scroll.current.scrollHeight - anchor.height;
      lastTop.current = scroll.current.scrollTop;
      prependAnchor.current = null;
      leave();
      return;
    }
    if (anchor) return;
    if (follow.current && !findOpen && !covered) toEnd();
    else if (!follow.current && !findOpen && scroll.current && fromEnd(scroll.current) >= 40)
      setAway(true);
  }, [events, history?.loadingEarlier, session?.id, covered]);
  // Heights keep changing after that scroll with nothing new said: a reply's Markdown drawn late, messages the page
  // had only estimated until they came into view (`content-visibility`), a resized window. While following, the
  // view keeps to the end through them.
  useEffect(() => {
    if (!scroll.current || !transcriptRoot.current) return;
    const observer = new ResizeObserver(() => {
      if (follow.current && !findOpen && !covered && !prependAnchor.current) toEnd();
    });
    observer.observe(scroll.current);
    observer.observe(transcriptRoot.current);
    return () => observer.disconnect();
  }, [session?.id, findOpen, covered]);

  return (
    <FindContext.Provider value={findStore}>
      {session && (
        <div className="conversation-tools">
          <span role="status">{copyStatus}</span>
          <IconButton title={t('session:find.open')} onClick={openFind}>
            <Search />
          </IconButton>
        </div>
      )}
      {findOpen && session && (
        <ConversationFind
          highlights={readOnly ? 'subagent' : 'conversation'}
          store={findStore}
          root={transcriptRoot}
          scroll={scroll}
          request={findRequest}
          history={{
            hasEarlier: !!history?.hasEarlier,
            busy: !!history?.loading || !!history?.loadingEarlier,
            first: history?.firstSequence ?? 0,
          }}
          loadEarlier={loadMore}
          close={() => {
            setFindOpen(false);
            if (!scroll.current) return;
            // The view stayed where the reader looked while output came in below.
            if (fromEnd(scroll.current) >= 40) leave();
            scroll.current.focus();
          }}
        />
      )}
      <div className="conversation-frame">
        <div
          className={`conversation ${searching ? 'searching' : ''}`}
          tabIndex={-1}
          ref={scroll}
          onContextMenu={(event) => {
            const target = event.target as HTMLElement;
            if (touched.current || target.closest('input, textarea, [contenteditable="true"]'))
              return;
            event.preventDefault();
            const selection = window.getSelection()?.toString() ?? '';
            const message = target.closest<HTMLElement>('[data-copy-text]');
            const block = target.closest('pre');
            const copy = (text: string) => {
              void copyText(text).then(
                () => setCopyStatus(t('common:copy.done')),
                () => setCopyStatus(t('common:copy.failed')),
              );
            };
            const passage = ask && selectedPassage(transcriptRoot.current)?.text;
            const items: MenuItem[] = [
              { label: t('common:copy.copy'), disabled: !selection, run: () => copy(selection) },
              ...(passage ? [{ label: t('session:composer.ask'), run: () => ask(passage) }] : []),
              ...(block
                ? [{ label: t('common:copy.code'), run: () => copy(block.textContent ?? '') }]
                : []),
              ...(message
                ? [
                    {
                      label: t('common:copy.message'),
                      run: () => copy(message.dataset.copyText ?? ''),
                    },
                  ]
                : []),
              {
                label: t('common:copy.selectAll'),
                run: () => {
                  if (!transcriptRoot.current) return;
                  const range = document.createRange();
                  range.selectNodeContents(transcriptRoot.current);
                  const selected = window.getSelection();
                  selected?.removeAllRanges();
                  selected?.addRange(range);
                },
              },
              { label: t('session:find.find'), separated: true, run: openFind },
            ];
            const { clientX: x, clientY: y } = event;
            const element = target.closest<HTMLElement>('[data-link]');
            const link = element?.dataset.link ? linkTarget(element.dataset.link, place) : null;
            clearTimeout(resting.current);
            setLinkCard(null);
            if (!element || !link) {
              setContextMenu({ x, y, items });
              return;
            }
            // A link's own choices come first; what is done to the text follows.
            void linkMenu(link, (note) => showLink(element, link, note), copy).then(
              (menu) =>
                setContextMenu({
                  x,
                  y,
                  heading: menu.heading,
                  items: [
                    ...menu.items,
                    ...(openInFiles && link.kind !== 'web'
                      ? [
                          {
                            label: t('session:link.showInFiles'),
                            icon: <PanelRight />,
                            run: () =>
                              openInFiles(
                                link.path,
                                filesWhere(link) ?? 'session',
                                link.line,
                                link.endLine,
                              ),
                          },
                        ]
                      : []),
                    { ...items[0], separated: true },
                    ...items.slice(1),
                  ],
                }),
              () => setContextMenu({ x, y, items }),
            );
          }}
          onClick={(event) => {
            // The window opens no page itself: a link is followed here, where the session's project is known.
            const anchor = (event.target as HTMLElement).closest<HTMLElement>('a[href]');
            if (!anchor || !transcriptRoot.current?.contains(anchor)) return;
            event.preventDefault();
            const link = anchor.dataset.link ? linkTarget(anchor.dataset.link, place) : null;
            clearTimeout(resting.current);
            const held = commandKey ? event.metaKey : event.ctrlKey;
            const where = link && filesWhere(link);
            if (link?.kind === 'web' && !held) {
              setLinkCard(null);
              setLeaving(link.url);
            } else if (
              link &&
              link.kind !== 'web' &&
              where &&
              openInFiles &&
              !(held && link.kind === 'path')
            ) {
              // A file or folder is looked at in the file panel; the key held opens it in its own application.
              setLinkCard(null);
              openInFiles(link.path, where, link.line, link.endLine, {
                x: event.clientX,
                y: event.clientY,
              });
            } else if (link) void followLink(link, (note) => showLink(anchor, link, note));
          }}
          onPointerOver={(event) => {
            const anchor = (event.target as HTMLElement).closest<HTMLElement>('a[data-link]');
            if (!anchor || linkCard?.note) return;
            clearTimeout(resting.current);
            resting.current = setTimeout(() => {
              const link = linkTarget(anchor.dataset.link!, place);
              if (link) showLink(anchor, link);
            }, 350);
          }}
          onPointerOut={(event) => {
            const anchor = (event.target as HTMLElement).closest('a[data-link]');
            if (!anchor || anchor.contains(event.relatedTarget as Node | null)) return;
            clearTimeout(resting.current);
            setLinkCard((card) => (card?.note ? card : null));
          }}
          onScroll={() => {
            // Only when one is shown: scrolling must not draw the conversation again.
            if (linkCard) setLinkCard(null);
            if (!scroll.current) return;
            const top = scroll.current.scrollTop;
            const end = fromEnd(scroll.current) < 40;
            // Coming down to the end follows again; only moving down does, so a slow wheel or a flick upwards is not
            // pulled back while output comes in fast. Moving up away from it leaves, by touch as well: heights that
            // settle or shrink keep the view at the end, where the reader never is after scrolling up.
            if (end && top > lastTop.current) rejoin();
            else if (!end && top < lastTop.current && (follow.current || !away)) leave();
            // Reading on upwards past what is loaded brings the page before it; a failed load waits for the button.
            if (top < lastTop.current && top < 240 && !loadError) void loadMore();
            lastTop.current = top;
          }}
          onTouchStart={(event) => {
            const touch = event.touches[0];
            pullStart.current =
              event.touches.length === 1 && history?.hasEarlier
                ? { x: touch.clientX, y: touch.clientY }
                : null;
          }}
          onTouchEnd={(event) => {
            const start = pullStart.current;
            pullStart.current = null;
            if (!start || event.currentTarget.scrollTop > 0) return;
            const touch = event.changedTouches[0];
            const down = touch.clientY - start.y;
            if (down > 40 && down > Math.abs(touch.clientX - start.x) * 1.5) {
              leave();
              void loadMore();
            }
          }}
          onPointerDown={(event) => {
            touched.current = event.pointerType === 'touch';
            // Steps opened or closed are being read where they are: stop following without mounting
            // the to-end button mid-tap, where it can intercept the upcoming click.
            if ((event.target as HTMLElement).closest('summary')) follow.current = false;
          }}
          onKeyDown={(event) => {
            if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"]'))
              return;
            if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) leave();
            else if (event.key === 'End') rejoin();
          }}
          onWheel={(event) => {
            // Left at once, before the scroll it starts arrives: output in between would pull the view back.
            if (
              event.deltaY < 0 &&
              scroll.current &&
              scroll.current.scrollHeight > scroll.current.clientHeight
            )
              leave();
            // A turn down that reaches the end follows again from it. The scroll it makes is told too late for that
            // when output is coming in: by then the end has moved on.
            if (event.deltaY > 0 && scroll.current && !follow.current) {
              const box = scroll.current;
              const by =
                event.deltaMode === 1
                  ? event.deltaY * 40
                  : event.deltaMode === 2
                    ? event.deltaY * box.clientHeight
                    : event.deltaY;
              if (fromEnd(box) <= by + 40) rejoin();
            }
            // A loaded page shorter than the window cannot scroll, so the wheel itself asks for more.
            if (event.deltaY < 0 && scroll.current?.scrollTop === 0 && !loadError) void loadMore();
          }}
        >
          {!session ? (
            <div className="empty-state">
              <MessageSquare />
              <h2>{t('session:empty.title')}</h2>
              <button
                type="button"
                className="button primary"
                disabled={!connected}
                onClick={newSession}
              >
                <Plus />
                {t('session:empty.create')}
              </button>
            </div>
          ) : (
            <div className="transcript" ref={transcriptRoot}>
              {loadError && (
                <div className="history-status" role="alert">
                  {loadError}
                </div>
              )}
              {history?.hasEarlier && (
                <button
                  type="button"
                  className={readOnly ? 'history-load agent-earlier' : 'history-load'}
                  disabled={!connected || history.loadingEarlier || history.loading}
                  onClick={() => void loadMore()}
                >
                  <ArrowUpToLine />
                  {history.loadingEarlier
                    ? t('session:history.loading')
                    : t('session:history.loadEarlier')}
                </button>
              )}
              {history?.loading && (
                <div className="history-status" role="status">
                  {t('session:history.syncing')}
                </div>
              )}
              {turns.length === 0 && !history?.loading && !readOnly && (
                <div className="empty-state">
                  <MessageSquare />
                  <h2>{session.title}</h2>
                  <span className="empty-project">{session.projectPath}</span>
                  {suggestions && suggest && suggestions.length > 0 && (
                    <div className="empty-suggestions">
                      <small>{t('session:empty.suggestions')}</small>
                      {suggestions.map((text) => (
                        <button
                          type="button"
                          className="empty-suggestion"
                          key={text}
                          onClick={() => suggest(text)}
                        >
                          <CornerDownRight />
                          {text}
                        </button>
                      ))}
                      {moreExamples && (
                        <button type="button" className="text-link" onClick={moreExamples}>
                          {t('session:empty.more')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              <LinkPlace.Provider value={place}>
                {turns.map((turn, index) => (
                  <TurnView
                    key={turn.id}
                    turn={turn}
                    native={native}
                    live={live}
                    latest={index === turns.length - 1}
                  />
                ))}
              </LinkPlace.Provider>
              {pending.length > 0 && (
                <PendingMessages messages={pending} now={sendNow} takeBack={takeBack} />
              )}
              {session.activeRun && background && (
                <div className="background-tasks">
                  <div className="run-indicator" role="status">
                    <span className={`running-dot${connected ? ' breathing' : ''}`} />
                    {tasks.length
                      ? t('session:background.count', { count: tasks.length })
                      : t('session:background.title')}
                    {!ownsRun && ` · ${t('session:run.offline')}`}
                  </div>
                  {/* The run is still on, so the controls that need it over are greyed out; this says why. */}
                  <p className="background-hint">
                    {t(ownsRun ? 'session:background.lockedSend' : 'session:background.locked')}
                  </p>
                  <ul>
                    {tasks.map((task) => (
                      <li key={task.id}>
                        <span>
                          {agentLink(task.id, false, task.description || task.kind)}
                          <TaskLine
                            since={listedAt(task.id)}
                            progress={progress?.[task.id]}
                            clock={clock}
                            connected={connected}
                          />
                        </span>
                        <button
                          type="button"
                          className="button"
                          disabled={!connected || !ownsRun || busy}
                          onClick={() => stopTask(task.id)}
                        >
                          {t('session:background.end')}
                        </button>
                      </li>
                    ))}
                  </ul>
                  {tasks.length !== 1 && (
                    <button
                      type="button"
                      className="button"
                      disabled={!connected || !ownsRun || busy}
                      onClick={stop}
                    >
                      {t('session:background.endAll')}
                    </button>
                  )}
                </div>
              )}
              {terminalControl}
              {/* A draft can hide the input's placeholder when the terminal needs a decision. */}
              {!terminalControl &&
                session.activeRun?.surface === 'terminal' &&
                session.activeRun.activity === 'waiting' && (
                  <div className="run-indicator" role="status">
                    {t('session:terminal.waiting')}
                  </div>
                )}
              {session.activeRun &&
                session.activeRun.surface !== 'terminal' &&
                !background &&
                (session.activeRun.status !== 'awaiting_approval' ? (
                  <RunStatus
                    tool={toolAtWork}
                    told={told}
                    since={Math.max(
                      clock.activityAt(session.id),
                      Date.parse(events.at(-1)?.createdAt ?? '') || 0,
                    )}
                    clock={clock}
                    connected={connected}
                    suffix={ownsRun ? '' : ` · ${t('session:run.offline')}`}
                  />
                ) : (
                  // The card above, where it is asked here, says so itself.
                  !(asked && ownsRun) && (
                    <div className="run-indicator" role="status">
                      <span className="running-dot" />
                      {t(
                        session.activeRun.waiting === 'question'
                          ? 'session:work.waitingAnswer'
                          : 'session:work.waitingApproval',
                      )}
                      {!ownsRun && ` · ${t('session:run.offline')}`}
                    </div>
                  )
                ))}
            </div>
          )}
          {session && away && (
            <div className="to-end">
              <IconButton
                title={t('session:toEnd')}
                className="to-end-button"
                onClick={() => {
                  rejoin();
                  toEnd();
                }}
              >
                <ArrowDown />
              </IconButton>
            </div>
          )}
        </div>
      </div>
      {contextMenu && (
        <Menu label={t('session:textMenu')} {...contextMenu} onClose={() => setContextMenu(null)} />
      )}
      {linkCard && !contextMenu && <LinkCardView card={linkCard} />}
      {ask && !contextMenu && <AskSelection root={transcriptRoot} ask={ask} />}
      {leaving && (
        <LeaveDialog
          url={leaving}
          close={() => setLeaving(null)}
          open={() => void followLink({ kind: 'web', url: leaving }, setCopyStatus)}
        />
      )}
    </FindContext.Provider>
  );
}

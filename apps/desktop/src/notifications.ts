import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';
import { say, t } from './i18n.ts';
import { timeAhead } from './messageTime.ts';
import { getPrefs, onPrefs } from './prefs.ts';
import type { NotifyKind, Prefs } from './prefs.ts';

export type Notice = {
  id: string;
  kind: NotifyKind;
  title: string;
  body: string;
  sessionId?: string;
  settingsSection?: 'mcp';
  bgService?: { deviceId?: string; name: string };
  // The project whose memory dialog the notice opens.
  memory?: { deviceId: string; path: string };
  at: number;
  read: boolean;
};
export type Notifications = {
  notices: Notice[];
  unread: number;
  // Reports something that happened outside the session list: a lost connection, a task that was not sent,
  // a local MCP failure, an unexpected background service exit (`external` keeps it even while viewing that session),
  // or a project's memory that its remote has it share. The last only waits in the list, with no system notification.
  push: (
    notice: Pick<
      Notice,
      'kind' | 'title' | 'body' | 'sessionId' | 'settingsSection' | 'bgService' | 'memory'
    > & {
      external?: boolean;
    },
  ) => void;
  markRead: () => void;
  clear: () => void;
  // Mutes a session in every window and for the service's plugins, or lets it be heard again.
  mute: (sessionId: string, muted: boolean) => Promise<void>;
};
const kept = 50;
const away = () => !document.hasFocus() || document.visibilityState === 'hidden';

export type NoticeDecision = 'drop' | 'quiet' | 'notify';

// Decides how a notice behaves on this client:
// - 'drop': notifications are off, the session is muted for every client, or the user is viewing it here.
// - 'quiet': the session's computer is silenced here — keep it in the bell list already read, without alerting.
// - 'notify': add it unread to the bell list and raise a system notification when the window is not in front.
export function decideNotice(
  notice: Pick<Notice, 'kind' | 'sessionId'> & { external?: boolean },
  prefs: Prefs['notify'],
  sessions: readonly Session[],
  { away, viewing }: { away: boolean; viewing: string | null },
): NoticeDecision {
  if (!prefs.enabled || !prefs[notice.kind]) return 'drop';
  const session = notice.sessionId
    ? sessions.find((item) => item.id === notice.sessionId)
    : undefined;
  if (session?.muted) return 'drop';
  if (!away && !notice.external && notice.sessionId && notice.sessionId === viewing) return 'drop';
  if (session?.device?.id && prefs.quietDevices.includes(session.device.id)) return 'quiet';
  return 'notify';
}

// Marks existing unread notices of silenced computers as read, keeping them in the list.
export function markQuietDeviceNoticesRead(
  notices: Notice[],
  sessions: readonly Session[],
  quietDevices: readonly string[],
): Notice[] {
  if (!quietDevices.length) return notices;
  const quiet = new Set(quietDevices);
  const belongsToQuiet = (sessionId?: string) => {
    if (!sessionId) return false;
    const session = sessions.find((item) => item.id === sessionId);
    return !!session?.device?.id && quiet.has(session.device.id);
  };
  return notices.some((notice) => !notice.read && belongsToQuiet(notice.sessionId))
    ? notices.map((notice) =>
        !notice.read && belongsToQuiet(notice.sessionId) ? { ...notice, read: true } : notice,
      )
    : notices;
}

// Watches every session's run for the moments that need the user — it ended, or it waits for an answer — and
// tells them: in the bell's list, and through the system's own notification when the window is not in front.
// The session being read in a focused window says it already and raises neither, and what the list holds
// about it counts as read; the service is told which one that is, so that its plugins do not push it either. A
// session the user muted raises nothing. A session on a computer silenced on this client stays in the bell's
// list already read and raises no system notification. Only what waits for the user's answer asks for
// attention in the taskbar.
export function useNotifications(client: ProxyClient, viewing: () => string | null): Notifications {
  const [notices, setNotices] = useState<Notice[]>([]);
  const view = useRef(viewing);
  view.current = viewing;

  const push = useCallback<Notifications['push']>(
    (notice) => {
      const prefs = getPrefs().notify;
      const elsewhere = away();
      const decision = decideNotice(notice, prefs, client.state.sessions, {
        away: elsewhere,
        viewing: view.current(),
      });
      if (decision === 'drop') return;
      const quiet = decision === 'quiet';
      const { external: _external, ...stored } = notice;
      setNotices((current) =>
        [{ ...stored, id: crypto.randomUUID(), at: Date.now(), read: quiet }, ...current].slice(
          0,
          kept,
        ),
      );
      if (elsewhere && !quiet && notice.kind !== 'memory')
        void window.desktop?.notify({
          title: notice.title,
          body: notice.body,
          sessionId: notice.sessionId ?? null,
          ...(notice.settingsSection ? { settingsSection: notice.settingsSection } : {}),
          ...(notice.bgService ? { bgService: notice.bgService } : {}),
          silent: !prefs.sound,
          attention: notice.kind === 'approval' || notice.kind === 'question',
        });
    },
    [client],
  );

  const seen = viewing();
  // Each connection is told anew which session a window in front of the user shows, and again whenever that changes.
  useEffect(() => {
    let said: string | null | undefined;
    const tell = () => {
      if (client.state.status !== 'connected') {
        said = undefined;
        return;
      }
      const shown = away() ? null : view.current();
      if (shown === said) return;
      said = shown;
      void client.request({ type: 'presence', sessionId: shown }).catch(() => {});
    };
    tell();
    window.addEventListener('focus', tell);
    window.addEventListener('blur', tell);
    document.addEventListener('visibilitychange', tell);
    const stop = client.subscribe(tell);
    return () => {
      stop();
      window.removeEventListener('focus', tell);
      window.removeEventListener('blur', tell);
      document.removeEventListener('visibilitychange', tell);
    };
  }, [client, seen]);
  useEffect(() => {
    const read = () => {
      const sessionId = view.current();
      if (!sessionId || away()) return;
      setNotices((current) =>
        current.some((notice) => !notice.read && notice.sessionId === sessionId)
          ? current.map((notice) =>
              notice.sessionId === sessionId ? { ...notice, read: true } : notice,
            )
          : current,
      );
    };
    read();
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.removeEventListener('focus', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [seen]);
  // Silencing a computer here marks its existing unread notices as read too, without removing them;
  // restoring alerts leaves existing entries alone.
  useEffect(() => {
    const quietRead = () => {
      const { quietDevices } = getPrefs().notify;
      if (!quietDevices.length) return;
      setNotices((current) =>
        markQuietDeviceNoticesRead(current, client.state.sessions, quietDevices),
      );
    };
    quietRead();
    return onPrefs(quietRead);
  }, [client]);

  useEffect(() => {
    let previous = new Map<string, Session['activeRun']>();
    let known = false;
    const inspect = () => {
      const { sessions, status } = client.state;
      if (status !== 'connected') {
        known = false;
        return;
      }
      const runs = new Map(sessions.map((session) => [session.id, session.activeRun]));
      // The first directory after connecting is the starting point, not a change.
      if (known)
        for (const session of sessions) {
          const before = previous.get(session.id);
          const now = session.activeRun;
          if (now?.surface === 'terminal' || before?.surface === 'terminal') continue;
          if (now?.status === 'awaiting_approval' && before?.status !== 'awaiting_approval')
            waiting(session);
          // Claude's turn is over once only background tasks go on; their ending without another turn is no news.
          if (now?.waiting === 'background' && before && before.waiting !== 'background')
            push({
              kind: 'done',
              title: t('nav:notice.taskDone'),
              body: session.title,
              sessionId: session.id,
            });
          if (before && !now && before.waiting !== 'background') ended(session, before.id);
        }
      previous = runs;
      known = true;
    };
    // The run's last events are merged into the store a moment after the session itself changes.
    const later = (report: () => void) => setTimeout(report, 200);
    const waiting = (session: Session) => {
      const question = session.activeRun?.waiting === 'question';
      push({
        kind: question ? 'question' : 'approval',
        title: question ? t('nav:notice.question') : t('nav:notice.approval'),
        body: session.title,
        sessionId: session.id,
      });
    };
    const ended = (session: Session, runId: string) =>
      later(() => {
        const events = (client.state.events[session.id] ?? []).filter(
          (event) => event.runId === runId,
        );
        const status = events.findLast((event) => event.payload.type === 'run.status')?.payload;
        const outcome = status?.type === 'run.status' ? status.status : undefined;
        // Stopping a run is the user's own doing.
        if (outcome === 'cancelled') return;
        // Only a run the plan quota refused leaves the session waiting for it.
        const limit = client.state.sessions.find((other) => other.id === session.id)?.usageLimit;
        if (limit?.continues) {
          push({
            kind: 'failed',
            title: t('nav:notice.limit'),
            body: t('nav:notice.limitBody', {
              title: session.title,
              at: timeAhead(t, limit.resetsAt),
            }),
            sessionId: session.id,
          });
          return;
        }
        const error = events.findLast((event) => event.payload.type === 'run.error')?.payload;
        if (outcome === 'failed' || error)
          push({
            kind: 'failed',
            title: t('nav:notice.taskFailed'),
            body:
              error?.type === 'run.error'
                ? t('nav:notice.failedBody', {
                    title: session.title,
                    error: error.phrase ? say(error.phrase, error.message) : error.message,
                  })
                : session.title,
            sessionId: session.id,
          });
        else
          push({
            kind: 'done',
            title: t('nav:notice.taskDone'),
            body: session.title,
            sessionId: session.id,
          });
      });
    inspect();
    return client.subscribe(inspect);
  }, [client, push]);
  // What a `ccdt` terminal's Claude does is seen by the service alone, which tells when it has said what it had to or
  // waits for a choice there, unless that terminal is in front of the user.
  useEffect(
    () =>
      client.onNotice(({ sessionId, kind }) => {
        const session = client.state.sessions.find((item) => item.id === sessionId);
        if (!session) return;
        push(
          kind === 'waiting'
            ? {
                kind: 'approval',
                title: t('nav:notice.terminalWaiting'),
                body: session.title,
                sessionId,
              }
            : { kind: 'done', title: t('nav:notice.taskDone'), body: session.title, sessionId },
        );
      }),
    [client, push],
  );

  return {
    notices,
    unread: notices.filter((notice) => !notice.read).length,
    push,
    markRead: useCallback(
      () => setNotices((current) => current.map((notice) => ({ ...notice, read: true }))),
      [],
    ),
    clear: useCallback(() => setNotices([]), []),
    mute: useCallback(
      async (sessionId: string, muted: boolean) => {
        await client.request({ type: 'session.mute', sessionId, muted });
        // What it said already goes with it.
        if (muted)
          setNotices((current) => current.filter((notice) => notice.sessionId !== sessionId));
      },
      [client],
    ),
  };
}

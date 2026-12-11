import { useState } from 'react';
import { Trans } from 'react-i18next';
import { Laptop, Link2, MessageSquarePlus, Server, Unlink } from 'lucide-react';
import { pathKey } from '@cc-desk-tunnel/protocol';
import type { Project, Session } from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';
import type { T } from './i18n.ts';
import { CopyButton } from './copy.tsx';
import { deviceName } from './device.ts';
import { projectName } from './paths.ts';
import { sharers } from './shared-memory.ts';
import { Modal } from './ui.tsx';

// The memory a project's sessions keep on the service: their own, or one shared with other projects, of this
// computer or others, because they have the same Git remote or because the user linked them (see
// apps/server/src/shared-memory.ts). The service decides; this shows it and passes on what the user changes.

export type MemoryMember = {
  // The computer, as the window names it, and whether it is the service's own.
  computer: string;
  server: boolean;
  name: string;
  path: string;
  reason: 'remote' | 'manual';
};

const same = (a: { device: { id: string }; path: string }, b: typeof a) =>
  a.device.id === b.device.id && pathKey(a.path) === pathKey(b.path);
// The other projects that share a project's memory, each with why (see shared-memory.ts), as the window names them.
export function memoryMembers(
  t: T,
  project: Project,
  projects: readonly Project[],
  serverDeviceId: string | null,
): MemoryMember[] {
  return sharers(project, projects).map(({ project: other, reason }) => ({
    computer: deviceName(t, other.device, serverDeviceId),
    server: other.device.id === serverDeviceId,
    name: projectName(other),
    path: other.path,
    reason,
  }));
}

// The projects a memory is shared with, as the dialog and the help's picture of it list them.
export function MemoryMembers({ members }: { members: MemoryMember[] }) {
  const t = useT();
  return (
    <ul className="memory-members">
      {members.map((member) => (
        <li key={`${member.computer}\n${member.path}`}>
          {member.server ? <Server /> : <Laptop />}
          <span className="memory-member">
            <strong>
              {t('session:memory.member', { computer: member.computer, name: member.name })}
            </strong>
            <small>{member.path}</small>
          </span>
          <span className="badge memory-reason">{t(`session:memory.reason.${member.reason}`)}</span>
        </li>
      ))}
    </ul>
  );
}

// A choice among the projects of every computer, by computer.
function ProjectChoice({
  label,
  projects,
  value,
  empty,
  serverDeviceId,
  onChange,
}: {
  label: string;
  projects: readonly Project[];
  value: string;
  // The choice of none, and what it reads.
  empty: string;
  serverDeviceId: string | null;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const computers = [...new Map(projects.map((project) => [project.device.id, project.device]))];
  return (
    <label className="memory-choice">
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{empty}</option>
        {computers.map(([id, device]) => (
          <optgroup key={id} label={deviceName(t, device, serverDeviceId)}>
            {projects
              .filter((project) => project.device.id === id)
              .map((project) => (
                <option key={project.path} value={choiceKey(project)}>
                  {`${projectName(project)} — ${project.path}`}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}
const choiceKey = (project: { device: { id: string }; path: string }) =>
  `${project.device.id}\n${project.path}`;
const chosen = (projects: readonly Project[], key: string) =>
  projects.find((project) => choiceKey(project) === key);

export function ProjectMemoryDialog({
  project,
  projects,
  serverDeviceId,
  connected,
  busy,
  error,
  link,
  unlink,
  tidy,
  close,
}: {
  project: Project;
  projects: readonly Project[];
  serverDeviceId: string | null;
  connected: boolean;
  busy: boolean;
  error: string | null;
  link: (to: Project) => void;
  unlink: () => void;
  // A new session that has the memory, with the prompt to tidy it in its input box.
  tidy: (prompt: string) => void;
  close: () => void;
}) {
  const t = useT();
  const [target, setTarget] = useState('');
  const members = memoryMembers(t, project, projects, serverDeviceId);
  const prompt = t('session:memory.full.prompt');
  const others = projects.filter(
    (other) =>
      !same(other, project) && (!project.memory || other.memory?.group !== project.memory.group),
  );
  return (
    <Modal
      title={t('session:memory.title', { name: projectName(project) })}
      onClose={close}
      help="memory#shared"
    >
      <div className="dialog-form memory-dialog">
        <p className="muted memory-remote">
          {project.remote ? (
            <Trans
              t={t}
              i18nKey="session:memory.remote"
              values={{ remote: project.remote }}
              components={{ code: <code /> }}
            />
          ) : (
            t('session:memory.noRemote')
          )}
        </p>
        {members.length ? (
          <>
            <p>{t('session:memory.shared', { count: members.length })}</p>
            <MemoryMembers members={members} />
          </>
        ) : (
          <p>
            {t('session:memory.alone')}
            {project.memory?.manual && ` ${t('session:memory.aloneUnlinked')}`}
          </p>
        )}
        {project.memory?.overfull && (
          <div className="memory-full" role="note">
            <strong>{t('session:memory.full.title')}</strong>
            <p>{t('session:memory.full.text')}</p>
            <p className="memory-prompt">{prompt}</p>
            <div className="memory-prompt-actions">
              <button
                type="button"
                className="button secondary"
                disabled={!connected || busy}
                onClick={() => tidy(prompt)}
              >
                <MessageSquarePlus />
                {t('session:memory.full.try')}
              </button>
              <CopyButton text={prompt} label={t('common:copy.copy')} />
            </div>
          </div>
        )}
        <form
          className="memory-link"
          onSubmit={(event) => {
            event.preventDefault();
            const to = chosen(others, target);
            if (to) link(to);
          }}
        >
          <ProjectChoice
            label={t('session:memory.linkLabel')}
            projects={others}
            value={target}
            empty={t('session:memory.linkPlaceholder')}
            serverDeviceId={serverDeviceId}
            onChange={setTarget}
          />
          <p className="muted">{t('session:memory.linkHint')}</p>
          <div className="dialog-actions">
            {members.length > 0 && (
              <button
                type="button"
                className="button secondary"
                disabled={!connected || busy}
                onClick={unlink}
              >
                <Unlink />
                {t('session:memory.unlink')}
              </button>
            )}
            <button
              className="button primary"
              disabled={!connected || busy || !chosen(others, target)}
            >
              <Link2 />
              {t('session:memory.link')}
            </button>
          </div>
        </form>
        {members.length > 0 && <p className="muted">{t('session:memory.unlinkHint')}</p>}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

// Which project's memory one session uses: its own project's, or another the user picks for it.
export function SessionMemoryDialog({
  session,
  projects,
  serverDeviceId,
  connected,
  busy,
  error,
  choose,
  close,
}: {
  session: Session;
  projects: readonly Project[];
  serverDeviceId: string | null;
  connected: boolean;
  busy: boolean;
  error: string | null;
  choose: (project: Project | null) => void;
  close: () => void;
}) {
  const t = useT();
  const own = (project: Project) =>
    project.device.id === session.device?.id &&
    pathKey(project.path) === pathKey(session.projectPath);
  const choices = projects.filter((project) => !own(project));
  const [value, setValue] = useState(
    session.memory
      ? choiceKey({ device: { id: session.memory.device }, path: session.memory.path })
      : '',
  );
  return (
    <Modal title={t('session:memory.session.title')} onClose={close} help="memory#shared">
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          choose(chosen(choices, value) ?? null);
        }}
      >
        <ProjectChoice
          label={t('session:memory.session.label')}
          projects={choices}
          value={value}
          empty={t(
            projects.some(own) ? 'session:memory.session.own' : 'session:memory.session.plain',
          )}
          serverDeviceId={serverDeviceId}
          onChange={setValue}
        />
        <p className="muted">{t('session:memory.session.hint')}</p>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={close}>
            {t('common:cancel')}
          </button>
          <button className="button primary" disabled={!connected || busy}>
            {t('common:save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

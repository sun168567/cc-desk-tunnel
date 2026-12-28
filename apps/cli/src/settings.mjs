import {
  cliSettingGroups,
  connectionWaits,
  idleCompactionFields,
  shellField,
  waitFields,
  waitRange,
} from '../../desktop/src/setting-fields.ts';
import { languageNames, languages } from '@cc-desk-tunnel/i18n';
import { t, useLanguage, wordsOf } from './i18n.mjs';
import { OPENERS } from './compose.mjs';

// The settings ccdt changes, with the desktop client's words and choices: how this computer connects, which ccdt
// keeps for itself, and the service's own and Claude Code's, which the service keeps for every client. Each has a
// name for `ccdt config <name> <value>`. What a terminal does not lend itself to is listed as not here yet, with
// where to set it meanwhile.

// What may be typed for on, off and the default: the words of either language are taken.
const ON = ['on', 'true', 'yes', '1', '开', '开启'];
const OFF = ['off', 'false', 'no', '0', '关', '关闭'];
const DEFAULT = ['default', 'unset', '默认', ''];
const onOff = (value) => (value ? t('cli:settings.on') : t('cli:settings.off'));
const fallback = () => t('cli:settings.default');
const list = (items) => items.join(t('cli:settings.separator'));

// The service's settings that ccdt shows; one that cannot be read is left out, with why.
export async function readRemote(service) {
  const read = async (type) => {
    try {
      return (await service.request({ type })).values;
    } catch (error) {
      return { error: error.message };
    }
  };
  // The Claude Code versions, with the newest published one looked up meanwhile.
  const versions = async () => {
    try {
      return await settled(
        service,
        await service.request({ type: 'claude.versions.get', check: true }),
        5000,
      );
    } catch (error) {
      return { error: error.message };
    }
  };
  const [compaction, cli, web, claude] = await Promise.all([
    read('compaction.get'),
    read('settings.get'),
    read('web.settings.get'),
    versions(),
  ]);
  // This computer as the service lists it, with its shells.
  const here = service.devices?.find((device) => device.id === service.deviceId);
  return { compaction, cli, web, claude, here };
}

// The versions once nothing is installed or looked up any more, as the service tells every connection; what it said
// last after `ms`.
function settled(service, versions, ms) {
  const busy = (state) => state.state === 'installing' || state.state === 'checking';
  if (!busy(versions)) return Promise.resolve(versions);
  return new Promise((resolve) => {
    let last = versions;
    const done = () => {
      clearTimeout(timer);
      service.off('message', heard);
      resolve(last);
    };
    const heard = (message) => {
      if (message.type !== 'claude.versions') return;
      last = message;
      if (!busy(message)) done();
    };
    const timer = setTimeout(done, ms);
    service.on('message', heard);
  });
}

// Every setting with its current value. `waits`, `language` and `compose` are ccdt's own: the waits in seconds, a
// missing one taking the default, the language it writes in, none for the system's, `compose` false where the compose
// box is off or the name of its key where that is not Ctrl+], and whether ccdt starts with it open. A language is named in itself, as the desktop client's settings name it.
export function entries({
  waits = {},
  language,
  compose,
  composeOpen,
  bypassPermissions,
  compaction,
  cli,
  web,
  claude,
  here,
} = {}) {
  const rows = [
    {
      name: 'ccdt.language',
      group: t('cli:settings.here'),
      title: t('cli:settings.language.title'),
      detail: t('cli:settings.language.detail'),
      kind: 'choice',
      value: language ?? null,
      unset: t('common:language.system'),
      options: languages.map((name) => [name, languageNames[name]]),
      read: String,
    },
    {
      name: 'ccdt.compose',
      group: t('cli:settings.here'),
      title: t('cli:settings.compose.title'),
      detail: t('cli:settings.compose.detail'),
      kind: 'choice',
      value: compose === false ? 'off' : (compose ?? 'ctrl+]'),
      options: [
        ...Object.entries(OPENERS).map(([name, { label }]) => [name, label]),
        ['off', onOff(false)],
      ],
      read: String,
    },
    {
      name: 'ccdt.composeOpen',
      group: t('cli:settings.here'),
      title: t('cli:settings.composeOpen.title'),
      detail: t('cli:settings.composeOpen.detail'),
      kind: 'switch',
      value: composeOpen === true,
    },
    {
      name: 'ccdt.bypassPermissions',
      group: t('cli:settings.here'),
      title: t('cli:settings.bypassPermissions.title'),
      detail: t('cli:settings.bypassPermissions.detail'),
      kind: 'switch',
      value: bypassPermissions === true,
    },
    ...waitFields(t).map(({ step, title, detail }) => ({
      name: `connection.${step}`,
      group: t('cli:settings.here'),
      title,
      detail: t('cli:settings.waitDetail', { detail, seconds: connectionWaits[step] }),
      kind: 'seconds',
      value: waits[step] ?? null,
      fallback: connectionWaits[step],
    })),
  ];
  // On Windows: Git Bash is listed whether or not this computer has it, and saved once it does.
  if (here && (here.platform ?? 'win32') === 'win32') {
    const has = (shell) => !!here.shells?.includes(shell);
    const shell = shellField(t);
    rows.push({
      name: 'device.shell',
      group: t('cli:settings.here'),
      ...shell,
      kind: 'choice',
      value: here.shell ?? null,
      options: shell.options.map(([name, words]) => [
        name,
        has(name) ? words : t('cli:settings.notFound', { words }),
      ]),
      available: shell.options.map(([name]) => name).filter(has),
      read: String,
    });
  }
  const usable = (values) => values && !values.error;
  const idle = idleCompactionFields(t);
  if (usable(compaction))
    rows.push(
      {
        name: 'compaction.enabled',
        group: t('cli:settings.server'),
        ...idle.enabled,
        kind: 'switch',
        value: compaction.enabled,
      },
      ...['afterMinutes', 'minTokens'].map((key) => {
        const field = idle[key];
        const name = (value) =>
          key === 'afterMinutes'
            ? t('cli:settings.minutes', { count: value })
            : `${value / 1000}K tokens`;
        return {
          name: `compaction.${key}`,
          group: t('cli:settings.server'),
          title: field.title,
          detail: field.detail,
          kind: 'choice',
          value: compaction[key],
          options: [...new Set([...field.options, compaction[key]])]
            .sort((a, b) => a - b)
            .map((value) => [String(value), name(value)]),
          read: Number,
        };
      }),
    );
  if (usable(web))
    rows.push({
      name: 'web.enabled',
      group: t('cli:settings.server'),
      title: t('cli:settings.web.title'),
      detail: web.url
        ? t('cli:settings.web.address', { url: web.url })
        : t('cli:settings.web.detail'),
      kind: 'switch',
      value: web.enabled,
    });
  rows.push({
    name: 'web.access',
    group: t('cli:settings.server'),
    title: t('cli:settings.web.access'),
    kind: 'pending',
    where: t('cli:settings.web.where'),
  });
  // The Claude Code that conversations and terminals start: the bundled one, or a custom one installed beside it.
  if (usable(claude)) {
    const group = `Claude Code · ${t('cli:settings.claude.group')}`;
    const title = t('settings:claudeVersions.custom');
    if (!claude.available)
      rows.push({
        name: 'claude.custom',
        group,
        title,
        kind: 'pending',
        where: t('settings:claudeVersions.unavailable'),
      });
    else {
      const named = (use) =>
        use === 'custom'
          ? t('settings:claudeVersions.customOption', { version: claude.custom })
          : t('settings:claudeVersions.bundledOption', { version: claude.bundled ?? '—' });
      rows.push({
        name: 'claude.custom',
        group,
        title,
        detail: t('cli:settings.claude.detail', {
          bundled: claude.bundled ?? '—',
          latest: claude.latest ?? '?',
        }),
        kind: 'version',
        value: claude.custom ?? null,
        unset: t('settings:claudeVersions.none'),
        write: (value) => value ?? '',
      });
      for (const use of ['chat', 'terminal'])
        rows.push({
          name: `claude.${use}`,
          group,
          title: t(`settings:claudeVersions.${use}`),
          detail: t(`settings:claudeVersions.${use}Detail`),
          kind: 'choice',
          value: claude.uses[use],
          options: ['bundled', ...(claude.custom ? ['custom'] : [])].map((name) => [
            name,
            named(name),
          ]),
          read: String,
        });
    }
  }
  if (usable(cli))
    for (const group of cliSettingGroups(t, cli))
      for (const field of group.fields)
        rows.push({
          ...field,
          name: `cli.${field.key}`,
          group: `Claude Code · ${group.name}`,
          value: cli[field.key],
        });
  rows.push(
    {
      name: 'cli.instructions',
      group: 'Claude Code',
      title: t('cli:settings.instructions.title'),
      kind: 'pending',
      where: t('cli:settings.instructions.where'),
    },
    {
      name: 'cli.account',
      group: 'Claude Code',
      title: t('cli:settings.account.title'),
      kind: 'pending',
      where: t('cli:settings.account.where'),
    },
  );
  return rows;
}

// How a value reads in the list.
export function shown(entry) {
  const { kind, value } = entry;
  if (kind === 'pending') return t('cli:settings.pending');
  if (kind === 'seconds')
    return value === null
      ? t('cli:settings.secondsDefault', { seconds: entry.fallback })
      : t('cli:settings.seconds', { seconds: value });
  if (kind === 'switch') return onOff(value);
  if (kind === 'version') return value ?? entry.unset;
  if (value === null || value === undefined)
    return kind === 'toggle' || kind === 'choice' ? (entry.unset ?? fallback()) : fallback();
  if (kind === 'toggle') return onOff(value);
  if (kind === 'choice')
    return entry.options.find(([option]) => option === String(value))?.[1] ?? String(value);
  return entry.write(value) || fallback();
}

// The choices a value is picked from, as [value, words]; none for a value that is typed.
export function choices(entry) {
  if (entry.kind === 'switch')
    return [
      [true, onOff(true)],
      [false, onOff(false)],
    ];
  if (entry.kind === 'toggle')
    return [
      [null, entry.unset ?? fallback()],
      [true, onOff(true)],
      [false, onOff(false)],
    ];
  if (entry.kind === 'choice')
    return [
      ...(entry.unset ? [[null, entry.unset]] : []),
      ...entry.options.map(([option, words]) => [entry.read(option), words]),
    ];
  return undefined;
}

// The value written as `text` on the command line or typed in; an error says what would do.
export function parse(entry, text) {
  const word = String(text).trim();
  const lower = word.toLowerCase();
  if (entry.kind === 'pending')
    throw new Error(t('cli:settings.notHere', { title: entry.title, where: entry.where }));
  // A custom version: a version number or the newest to install, none to uninstall.
  if (entry.kind === 'version') {
    const remove = t('settings:claudeVersions.remove').toLowerCase();
    if ([...DEFAULT, 'none', 'remove', 'uninstall', remove].includes(lower)) return null;
    if (lower === 'latest') return 'latest';
    if (/^\d+\.\d+\.\d+$/.test(word)) return word;
    throw new Error(t('cli:settings.claude.words', { title: entry.title }));
  }
  if (entry.kind !== 'switch' && DEFAULT.includes(lower)) return null;
  if (entry.kind === 'switch' || entry.kind === 'toggle') {
    if (ON.includes(lower)) return true;
    if (OFF.includes(lower)) return false;
    throw new Error(
      t(entry.kind === 'toggle' ? 'cli:settings.onOffDefault' : 'cli:settings.onOff', {
        title: entry.title,
      }),
    );
  }
  if (entry.kind === 'seconds') {
    const seconds = Number(word);
    if (Number.isInteger(seconds) && seconds >= waitRange.min && seconds <= waitRange.max)
      return seconds;
    throw new Error(
      t('cli:settings.secondsRange', {
        title: entry.title,
        min: waitRange.min,
        max: waitRange.max,
      }),
    );
  }
  if (entry.kind === 'choice') {
    const found = entry.options.find(
      ([option, words]) => option.toLowerCase() === lower || words === word,
    );
    if (found) return entry.read(found[0]);
    throw new Error(
      t('cli:settings.options', {
        title: entry.title,
        options: list([
          ...entry.options.map(([option]) => option),
          ...(entry.unset ? ['default'] : []),
        ]),
      }),
    );
  }
  return entry.read(word);
}

// Keeps a value: ccdt's own in its configuration, the service's by asking it, as the desktop client does. Returns
// the value kept where it is not the one given: the version a custom one installed as the newest is.
export async function save(entry, value, { config, service, tell = () => {} }) {
  const [scope, key] = [
    entry.name.slice(0, entry.name.indexOf('.')),
    entry.name.slice(entry.name.indexOf('.') + 1),
  ];
  if (scope === 'ccdt') {
    if (key === 'compose')
      config.compose = value === 'off' ? false : value && value !== 'ctrl+]' ? value : undefined;
    else if (key === 'composeOpen') config.composeOpen = value ? true : undefined;
    else if (key === 'bypassPermissions') config.bypassPermissions = value ? true : undefined;
    else config.language = value ?? undefined;
    config.save();
    useLanguage(config.language);
    return;
  }
  if (scope === 'connection') {
    const { [key]: _left, ...rest } = config.waits;
    config.waits = value === null ? rest : { ...rest, [key]: value };
    config.save();
    return;
  }
  if (!service) throw new Error(t('cli:settings.connectFirst'));
  if (scope === 'claude') {
    if (key !== 'custom') {
      await service.request({ type: 'claude.versions.use', uses: { [key]: value } });
      return undefined;
    }
    if (value === null) {
      await service.request({ type: 'claude.versions.remove' });
      return undefined;
    }
    // Installing takes a while in the service; ccdt waits for it, as the desktop client shows it.
    tell(t('cli:settings.claude.installing'));
    const versions = await settled(
      service,
      await service.request({ type: 'claude.versions.install', version: value }),
      20 * 60_000,
    );
    if (versions.state === 'failed') throw new Error(wordsOf(versions.detail));
    if (versions.state !== 'idle') throw new Error(t('cli:settings.claude.notDone'));
    return versions.custom;
  }
  if (scope === 'device') {
    if (value && !entry.available.includes(value)) throw new Error(shellField(t).missing);
    await service.request({ type: 'device.shell', shell: value });
    return;
  }
  const type = {
    compaction: 'compaction.update',
    web: 'web.settings.update',
    cli: 'settings.update',
  }[scope];
  await service.request({ type, values: { [key]: value } });
}

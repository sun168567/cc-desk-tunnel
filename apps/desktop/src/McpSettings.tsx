import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { ChevronRight, Plus, Trash2 } from 'lucide-react';
import { type T, useT } from './i18n.ts';
import type { ProxyClient } from './client.ts';
import { deviceName } from './device.ts';
import {
  MAX_MCP_NAME_LENGTH,
  type McpTransport,
  isValidMcpName,
  splitArgs,
  suggestNameFromCommand,
  suggestNameFromUrl,
  transportLabel,
} from './mcp-form.ts';
import { IconButton, Modal, SettingsHeading, Switch } from './ui.tsx';

export type { McpTransport };
export type McpState = 'idle' | 'connecting' | 'ready' | 'error' | 'disabled';

// A local MCP server as projected across IPC by `electron/mcp-ipc.mjs`: secrets stay in the main
// process, so only redacted targets, env/header key names, and live hub statuses reach the window.
export type McpServerItem = {
  name: string;
  transport: McpTransport;
  // Whether this window's service may use it.
  enabled: boolean;
  // Open to every service, or else to how many services besides this window's.
  allServices?: boolean;
  otherServices?: number;
  state: McpState;
  tools?: number;
  error?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
};

export type McpSnapshot = {
  file: string;
  servers: McpServerItem[];
};

export type McpServerInput =
  | {
      type: 'stdio';
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      enabled?: boolean;
    }
  | {
      type: 'http' | 'sse';
      url: string;
      headers?: Record<string, string>;
      enabled?: boolean;
    };

export type McpSkippedItem = {
  name: string;
  code: string;
};

export type McpJsonPreview = {
  servers: Array<{
    name: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    envKeys?: string[];
    headerKeys?: string[];
  }>;
  skipped: McpSkippedItem[];
};

export type McpImportResult = {
  added: string[];
  updated: string[];
  skipped: McpSkippedItem[];
};

type AddMode = 'json' | 'stdio' | 'http' | 'sse';

const JSON_PLACEHOLDER = '{ "mcpServers": { … } }';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function stateText(t: T, item: { state: McpState; tools?: number }) {
  switch (item.state) {
    case 'ready':
      return item.tools !== undefined
        ? t('settings:mcp.state.readyTools', { count: item.tools })
        : t('settings:mcp.state.ready');
    case 'connecting':
      return t('settings:mcp.state.connecting');
    case 'idle':
      return t('settings:mcp.state.idle');
    case 'error':
      return t('settings:mcp.state.error');
    case 'disabled':
      return t('settings:mcp.state.disabled');
  }
}

function skipReason(t: T, code: string) {
  switch (code) {
    case 'INVALID_NAME':
      return t('settings:mcp.skip.INVALID_NAME');
    case 'UNSUPPORTED_TRANSPORT':
      return t('settings:mcp.skip.UNSUPPORTED_TRANSPORT');
    default:
      return t('settings:mcp.skip.INVALID_CONFIG');
  }
}

function targetSummary(
  t: T,
  item: {
    transport: McpTransport;
    command?: string;
    args?: string[];
    url?: string;
    envKeys?: string[];
    headerKeys?: string[];
  },
) {
  const parts: string[] = [];
  if (item.transport === 'stdio') {
    const line = [item.command, ...(item.args ?? [])].filter(Boolean).join(' ');
    if (line) parts.push(line);
    if (item.envKeys?.length) {
      parts.push(t('settings:mcp.envKeys', { keys: item.envKeys.join(', ') }));
    }
  } else {
    if (item.url) parts.push(item.url);
    if (item.headerKeys?.length) {
      parts.push(t('settings:mcp.headerKeys', { keys: item.headerKeys.join(', ') }));
    }
  }
  return parts.join(' · ');
}

function parseEnvLines(text: string, t: T): { env?: Record<string, string>; error?: string } {
  const env: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const eq = raw.indexOf('=');
    const key = eq >= 0 ? raw.slice(0, eq).trim() : '';
    if (eq <= 0 || !key || /\s/.test(key)) {
      return { error: t('settings:mcp.badEnvLine', { line: i + 1 }) };
    }
    env[key] = raw.slice(eq + 1);
  }
  return Object.keys(env).length > 0 ? { env } : {};
}

function parseHeaderLines(
  text: string,
  t: T,
): { headers?: Record<string, string>; error?: string } {
  const headers: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const colon = raw.indexOf(':');
    const key = colon >= 0 ? raw.slice(0, colon).trim() : '';
    if (colon <= 0 || !key) {
      return { error: t('settings:mcp.badHeaderLine', { line: i + 1 }) };
    }
    headers[key] = raw.slice(colon + 1).trim();
  }
  return Object.keys(headers).length > 0 ? { headers } : {};
}

// Local MCP servers and live statuses from the main process, refreshed whenever the user, ccdt, or
// an upstream changes state.
// The entries as the service at `url` has them.
function useLocalMcps(url: string) {
  const [kept, setKept] = useState<McpSnapshot | null>(null);
  useEffect(() => {
    const mcp = window.desktop?.mcp;
    if (!mcp) return;
    let live = true;
    const load = () =>
      void mcp.load(url).then(
        (value) => live && setKept(value),
        () => {},
      );
    load();
    const stop = mcp.onChanged(load);
    return () => {
      live = false;
      stop();
    };
  }, [url]);
  return kept;
}

// Desktop settings page for MCP servers running on this computer: lists redacted entries with live
// status from the resident McpHub, toggles, removal, and an Add modal for JSON, stdio, Streamable HTTP, or SSE.
export default function McpSettings({ client, url }: { client: ProxyClient; url: string }) {
  const t = useT();
  const kept = useLocalMcps(url);
  const devices = useSyncExternalStore(client.subscribe, () => client.getSnapshot().devices);
  const [selfDeviceId, setSelfDeviceId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const mcp = window.desktop?.mcp;

  useEffect(() => {
    let active = true;
    void window.desktop?.device?.().then(
      (info) => active && setSelfDeviceId(info.id),
      () => {},
    );
    return () => {
      active = false;
    };
  }, []);

  if (!kept || !mcp) return null;

  // Each desktop window connects to one server; read the exact `ccName` that THIS server assigned
  // for each offered local MCP server. Servers not yet reported by the server omit the Claude name.
  const selfMcps = selfDeviceId
    ? devices.find((device) => device.id === selfDeviceId)?.mcps
    : undefined;
  const ccNames = new Map(
    (selfMcps ?? [])
      .filter((item): item is typeof item & { ccName: string } => typeof item.ccName === 'string')
      .map((item) => [item.name, item.ccName]),
  );

  async function run(task: () => Promise<unknown>) {
    setError('');
    try {
      await task();
    } catch (failure) {
      setError(message(failure));
    }
  }

  return (
    <>
      <p className="muted page-section-note">{t('settings:mcp.intro')}</p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <SettingsHeading>{t('settings:mcp.list')}</SettingsHeading>
      <div className="card">
        {kept.servers.length === 0 ? (
          <div className="setting-row">
            <span className="muted">{t('settings:mcp.empty')}</span>
          </div>
        ) : (
          kept.servers.map((server) => {
            const summary = targetSummary(t, server);
            const claudeName = server.enabled ? ccNames.get(server.name) : undefined;
            return (
              <div className="setting-row mcp-row" key={server.name}>
                <span>
                  <strong className="mcp-title">
                    <span>{server.name}</span>
                    <span className="mcp-tag">{transportLabel(server.transport)}</span>
                  </strong>
                  {summary && <small className="mcp-target">{summary}</small>}
                  {(server.allServices || !!server.otherServices) && (
                    <small className="mcp-services">
                      {server.allServices
                        ? t('settings:mcp.allServices')
                        : t('settings:mcp.otherServices', { count: server.otherServices ?? 0 })}
                    </small>
                  )}
                  {claudeName && (
                    <small className="mcp-claude-name">
                      {t('settings:mcp.inClaude', { name: claudeName })}
                    </small>
                  )}
                  {server.state === 'error' && server.error && (
                    <small className="mcp-error">{server.error}</small>
                  )}
                </span>
                <div className="setting-actions">
                  <span className={`setting-value mcp-state mcp-state-${server.state}`}>
                    {stateText(t, server)}
                  </span>
                  <Switch
                    label={t('settings:mcp.toggle', { name: server.name })}
                    checked={server.enabled}
                    onChange={(on) => void run(() => mcp.setOpen(url, server.name, on))}
                  />
                  <IconButton
                    title={t('settings:mcp.remove', { name: server.name })}
                    onClick={() => void run(() => mcp.remove(server.name))}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
              </div>
            );
          })
        )}
        <div className="setting-row">
          <button type="button" className="button" onClick={() => setAdding(true)}>
            <Plus />
            {t('settings:mcp.add')}
          </button>
        </div>
      </div>
      {kept.file && (
        <p className="muted page-section-note">
          {t('settings:mcp.configFile')}
          <code className="setting-path">{kept.file}</code>
        </p>
      )}
      {adding && <AddMcpDialog service={url} close={() => setAdding(false)} />}
    </>
  );
}

// What it adds is for `service`, the window's service, alone.
function AddMcpDialog({ service, close }: { service: string; close: () => void }) {
  const t = useT();
  const nameErrorId = useId();
  const [mode, setMode] = useState<AddMode>('json');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submitAttempted, setSubmitAttempted] = useState(false);

  // stdio state
  const [stdioName, setStdioName] = useState('');
  const [stdioNameEdited, setStdioNameEdited] = useState(false);
  const [commandLine, setCommandLine] = useState('');
  const [cwd, setCwd] = useState('');
  const [envText, setEnvText] = useState('');

  // Streamable HTTP / SSE state (shared so switching between them keeps typed fields)
  const [urlName, setUrlName] = useState('');
  const [urlNameEdited, setUrlNameEdited] = useState(false);
  const [url, setUrl] = useState('');
  const [headersText, setHeadersText] = useState('');

  // Paste JSON state
  const [jsonText, setJsonText] = useState('');
  const [jsonName, setJsonName] = useState('');
  const [preview, setPreview] = useState<McpJsonPreview | null>(null);
  const [previewError, setPreviewError] = useState('');

  const invalidNameText = t('desktop:mcp.invalidName', { max: MAX_MCP_NAME_LENGTH });
  const stdioNameTrimmed = stdioName.trim();
  const stdioNameInvalid =
    (stdioName !== '' || submitAttempted) && !isValidMcpName(stdioNameTrimmed);
  const urlNameTrimmed = urlName.trim();
  const urlNameInvalid = (urlName !== '' || submitAttempted) && !isValidMcpName(urlNameTrimmed);
  const jsonNameTrimmed = jsonName.trim();
  const jsonNameInvalid = jsonName !== '' && !isValidMcpName(jsonNameTrimmed);

  useEffect(() => {
    if (mode !== 'json') return;
    const trimmed = jsonText.trim();
    if (!trimmed || jsonNameInvalid) {
      setPreview(null);
      setPreviewError('');
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void window.desktop!.mcp.previewJson(trimmed, jsonNameTrimmed || undefined).then(
        (result) => {
          if (!active) return;
          setPreview(result);
          setPreviewError('');
        },
        (failure) => {
          if (!active) return;
          setPreview(null);
          setPreviewError(message(failure));
        },
      );
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [mode, jsonText, jsonNameTrimmed, jsonNameInvalid]);

  async function submit() {
    setError('');
    setSubmitAttempted(true);
    const mcp = window.desktop!.mcp;
    if (mode === 'stdio') {
      if (!isValidMcpName(stdioNameTrimmed)) return;
      const [command = '', ...args] = splitArgs(commandLine);
      if (!command) {
        setError(t('desktop:mcp.commandRequired'));
        return;
      }
      const parsedEnv = parseEnvLines(envText, t);
      if (parsedEnv.error) {
        setError(parsedEnv.error);
        return;
      }
      const trimmedCwd = cwd.trim();
      setBusy(true);
      try {
        await mcp.save(service, stdioNameTrimmed, {
          type: 'stdio',
          command,
          ...(args.length > 0 ? { args } : {}),
          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
          ...(parsedEnv.env ? { env: parsedEnv.env } : {}),
        });
        close();
      } catch (failure) {
        setError(message(failure));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (mode === 'http' || mode === 'sse') {
      if (!isValidMcpName(urlNameTrimmed)) return;
      const parsedHeaders = parseHeaderLines(headersText, t);
      if (parsedHeaders.error) {
        setError(parsedHeaders.error);
        return;
      }
      setBusy(true);
      try {
        await mcp.save(service, urlNameTrimmed, {
          type: mode,
          url: url.trim(),
          ...(parsedHeaders.headers ? { headers: parsedHeaders.headers } : {}),
        });
        close();
      } catch (failure) {
        setError(message(failure));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (jsonNameInvalid) return;
    setBusy(true);
    try {
      await mcp.importJson(service, jsonText.trim(), jsonNameTrimmed || undefined);
      close();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  const switchMode = (next: AddMode) => {
    setMode(next);
    setError('');
    setSubmitAttempted(false);
  };

  return (
    <Modal title={t('settings:mcp.add')} help="mcp#kinds" onClose={() => !busy && close()}>
      <form
        className="web-settings-form mcp-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) void submit();
        }}
      >
        <div
          className="stat-chips mcp-mode-chips"
          role="tablist"
          aria-label={t('settings:mcp.mode.label')}
        >
          {(
            [
              ['json', t('settings:mcp.mode.json')],
              ['stdio', transportLabel('stdio')],
              ['http', transportLabel('http')],
              ['sse', transportLabel('sse')],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              aria-pressed={mode === id}
              className="stat-chip"
              disabled={busy}
              onClick={() => switchMode(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <fieldset disabled={busy}>
          {mode === 'json' && (
            <>
              <label>
                {t('settings:mcp.json')}
                <textarea
                  required
                  rows={7}
                  spellCheck={false}
                  value={jsonText}
                  placeholder={JSON_PLACEHOLDER}
                  onChange={(event) => setJsonText(event.target.value)}
                />
                <small className="muted">{t('settings:mcp.jsonDetail')}</small>
              </label>
              <div className="mcp-field">
                <label>
                  {t('settings:mcp.jsonName')}
                  <input
                    maxLength={MAX_MCP_NAME_LENGTH}
                    value={jsonName}
                    aria-invalid={jsonNameInvalid || undefined}
                    aria-describedby={jsonNameInvalid ? nameErrorId : undefined}
                    onChange={(event) => setJsonName(event.target.value)}
                  />
                </label>
                {jsonNameInvalid && (
                  <small id={nameErrorId} className="mcp-error" role="alert">
                    {invalidNameText}
                  </small>
                )}
              </div>
              {previewError && <small className="mcp-error">{previewError}</small>}
              {preview && (preview.servers.length > 0 || preview.skipped.length > 0) && (
                <div className="mcp-preview" aria-live="polite">
                  {preview.servers.length > 0 && (
                    <div className="mcp-preview-group">
                      <strong>{t('settings:mcp.jsonPreview')}</strong>
                      <ul>
                        {preview.servers.map((entry) => (
                          <li key={entry.name}>
                            <span className="mcp-title">
                              <span>{entry.name}</span>
                              <span className="mcp-tag">{transportLabel(entry.transport)}</span>
                            </span>
                            <small className="muted">{targetSummary(t, entry)}</small>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {preview.skipped.length > 0 && (
                    <div className="mcp-preview-group">
                      <strong>{t('settings:mcp.jsonSkipped')}</strong>
                      <ul>
                        {preview.skipped.map((entry) => (
                          <li key={entry.name}>
                            <small className="mcp-error">
                              {entry.name}: {skipReason(t, entry.code)}
                            </small>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {mode === 'stdio' && (
            <>
              <label>
                {t('settings:mcp.command')}
                <input
                  required
                  spellCheck={false}
                  value={commandLine}
                  onChange={(event) => {
                    const next = event.target.value;
                    setCommandLine(next);
                    if (!stdioNameEdited) setStdioName(suggestNameFromCommand(next));
                  }}
                />
              </label>
              <div className="mcp-field">
                <label>
                  {t('settings:mcp.name')}
                  <input
                    required
                    maxLength={MAX_MCP_NAME_LENGTH}
                    value={stdioName}
                    aria-invalid={stdioNameInvalid || undefined}
                    aria-describedby={stdioNameInvalid ? nameErrorId : undefined}
                    onChange={(event) => {
                      const next = event.target.value;
                      setStdioName(next);
                      setStdioNameEdited(next.trim() !== '');
                    }}
                  />
                </label>
                {stdioNameInvalid && (
                  <small id={nameErrorId} className="mcp-error" role="alert">
                    {invalidNameText}
                  </small>
                )}
              </div>
              <label>
                {t('settings:mcp.env')}
                <textarea
                  rows={3}
                  autoComplete="off"
                  spellCheck={false}
                  value={envText}
                  placeholder="KEY=VALUE"
                  onChange={(event) => setEnvText(event.target.value)}
                />
                <small className="muted">{t('settings:mcp.envDetail')}</small>
              </label>
              <details className="mcp-more">
                <summary>
                  <ChevronRight aria-hidden="true" />
                  {t('settings:mcp.moreOptions')}
                </summary>
                <div className="mcp-more-body">
                  <label>
                    {t('settings:mcp.cwd')}
                    <input value={cwd} onChange={(event) => setCwd(event.target.value)} />
                  </label>
                </div>
              </details>
            </>
          )}

          {(mode === 'http' || mode === 'sse') && (
            <>
              <label>
                {t('settings:mcp.url')}
                <input
                  required
                  spellCheck={false}
                  value={url}
                  onChange={(event) => {
                    const next = event.target.value;
                    setUrl(next);
                    if (!urlNameEdited) setUrlName(suggestNameFromUrl(next));
                  }}
                />
              </label>
              <div className="mcp-field">
                <label>
                  {t('settings:mcp.name')}
                  <input
                    required
                    maxLength={MAX_MCP_NAME_LENGTH}
                    value={urlName}
                    aria-invalid={urlNameInvalid || undefined}
                    aria-describedby={urlNameInvalid ? nameErrorId : undefined}
                    onChange={(event) => {
                      const next = event.target.value;
                      setUrlName(next);
                      setUrlNameEdited(next.trim() !== '');
                    }}
                  />
                </label>
                {urlNameInvalid && (
                  <small id={nameErrorId} className="mcp-error" role="alert">
                    {invalidNameText}
                  </small>
                )}
              </div>
              <label>
                {t('settings:mcp.headers')}
                <textarea
                  rows={3}
                  autoComplete="off"
                  spellCheck={false}
                  value={headersText}
                  placeholder={t('settings:mcp.headersPlaceholder')}
                  onChange={(event) => setHeadersText(event.target.value)}
                />
                <small className="muted">{t('settings:mcp.headersDetail')}</small>
              </label>
            </>
          )}
        </fieldset>

        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={close}>
            {t('common:cancel')}
          </button>
          <button className="button primary" disabled={busy}>
            {t('settings:mcp.addConfirm')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Read-only view for browser and mobile clients: lists each online computer's reported local MCP
// servers (`devices[].mcps`) with status, tool count, and sanitized errors.
export function DeviceMcpSettings({ client }: { client: ProxyClient }) {
  const t = useT();
  const devices = useSyncExternalStore(client.subscribe, () => client.getSnapshot().devices);
  const serverDeviceId = useSyncExternalStore(
    client.subscribe,
    () => client.getSnapshot().serverDeviceId,
  );
  const computers = devices.filter((device) => !device.server && device.id !== serverDeviceId);

  return (
    <div className="mcp-devices">
      <p className="muted page-section-note">{t('settings:mcp.readonlyIntro')}</p>
      {computers.length === 0 ? (
        <div className="card">
          <div className="setting-row">
            <span className="muted">{t('settings:mcp.noComputers')}</span>
          </div>
        </div>
      ) : (
        computers.map((computer) => {
          const list = computer.mcps ?? [];
          return (
            <div key={computer.id}>
              <SettingsHeading>{deviceName(t, computer, serverDeviceId)}</SettingsHeading>
              <div className="card">
                {list.length === 0 ? (
                  <div className="setting-row">
                    <span className="muted">{t('settings:mcp.deviceEmpty')}</span>
                  </div>
                ) : (
                  list.map((server) => (
                    <div className="setting-row mcp-row" key={server.name}>
                      <span>
                        <strong className="mcp-title">
                          <span>{server.name}</span>
                          <span className="mcp-tag">{transportLabel(server.transport)}</span>
                        </strong>
                        {server.ccName && (
                          <small className="mcp-claude-name">
                            {t('settings:mcp.inClaude', { name: server.ccName })}
                          </small>
                        )}
                        {server.state === 'error' && server.error && (
                          <small className="mcp-error">{server.error}</small>
                        )}
                      </span>
                      <span className={`setting-value mcp-state mcp-state-${server.state}`}>
                        {stateText(t, server)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

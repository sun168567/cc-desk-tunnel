import { readFileSync, mkdirSync } from 'node:fs';
import { replaceFile } from './replace-file.ts';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { nativeSettingsSchema } from '@cc-desk-tunnel/protocol';
import type { NativeSettings } from '@cc-desk-tunnel/protocol';

// The official CLI's user settings file. The proxy edits only the keys in the protocol schema and keeps every
// other key as it found it; a new CLI process reads the file when it starts, so changes apply from the next run.
export function settingsPath(configDirectory = process.env.CLAUDE_CONFIG_DIR) {
  return join(configDirectory ?? join(homedir(), '.claude'), 'settings.json');
}

// Settings the CLI takes as environment variables, which the file holds under `env` as text.
const variables: Partial<Record<keyof NativeSettings, string>> = {
  toolSearch: 'ENABLE_TOOL_SEARCH',
  todoTools: 'CLAUDE_CODE_ENABLE_TODO_TOOLS',
};
// Settings the file holds under `permissions`.
const permissionKeys = new Set<keyof NativeSettings>([
  'denyInsteadOfPrompting',
  'blockWritesOutsideWorkingDirectories',
]);
const section = (file: Record<string, unknown>, name: string) =>
  file[name] && typeof file[name] === 'object' && !Array.isArray(file[name])
    ? (file[name] as Record<string, unknown>)
    : {};
const environment = (file: Record<string, unknown>) => section(file, 'env');

export function readSettingsFile(path = settingsPath()): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Settings file is not an object');
  return value;
}

export function writeSettingsFile(file: Record<string, unknown>, path = settingsPath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFile(path, JSON.stringify(file, null, 2) + '\n');
}

export function readNativeSettings(path = settingsPath()): NativeSettings {
  const file = readSettingsFile(path);
  // A value the schema does not accept was written by hand; it is shown as unset and left alone until changed here.
  return Object.fromEntries(
    Object.entries(nativeSettingsSchema.shape).map(([key, schema]) => {
      const variable = variables[key as keyof NativeSettings];
      if (variable) {
        const text = environment(file)[variable];
        return [key, text === 'true' ? true : text === 'false' ? false : null];
      }
      const value = permissionKeys.has(key as keyof NativeSettings)
        ? section(file, 'permissions')[key]
        : file[key];
      const parsed = schema.safeParse(value ?? null);
      return [key, parsed.success ? parsed.data : null];
    }),
  ) as NativeSettings;
}

export function safeReadNativeSettings() {
  try {
    return readNativeSettings();
  } catch {
    return undefined;
  }
}

export function updateNativeSettings(values: Partial<NativeSettings>, path = settingsPath()) {
  const file = readSettingsFile(path);
  for (const [key, value] of Object.entries(values)) {
    const variable = variables[key as keyof NativeSettings];
    if (variable) {
      if (value === undefined) continue;
      const env = { ...environment(file) };
      if (value === null) delete env[variable];
      else env[variable] = String(value);
      if (Object.keys(env).length) file.env = env;
      else delete file.env;
      continue;
    }
    if (permissionKeys.has(key as keyof NativeSettings)) {
      if (value === undefined) continue;
      const permissions = { ...section(file, 'permissions') };
      if (value === null) delete permissions[key];
      else permissions[key] = value;
      if (Object.keys(permissions).length) file.permissions = permissions;
      else delete file.permissions;
      continue;
    }
    if (value === null) delete file[key];
    else if (value !== undefined) file[key] = value;
  }
  writeSettingsFile(file, path);
  return readNativeSettings(path);
}

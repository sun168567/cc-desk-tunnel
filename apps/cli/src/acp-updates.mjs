import { wordsOf } from './i18n.mjs';

const advertised = (value) => value && typeof value === 'object' && !Array.isArray(value);
const statuses = new Set(['compacting', 'null', 'status', 'requesting', 'idle']);

export function nativeSessionUpdate(payload, { sequence, live, capabilities }) {
  if (payload.type === 'native.compact' && advertised(capabilities?.compaction))
    return {
      sessionUpdate: 'compaction_update',
      compactionId: `ccdt-compact-${sequence}`,
      status: 'completed',
    };
  if (
    payload.type !== 'native.notice' ||
    !live ||
    !advertised(capabilities?.notices) ||
    statuses.has(payload.text)
  )
    return undefined;

  const lines = wordsOf(payload.text).trim().split(/\r?\n/);
  const title = lines.shift().trim();
  if (!title) return undefined;
  const description = lines.join('\n').trim();
  return {
    sessionUpdate: 'notice',
    severity: 'info',
    title,
    ...(description ? { description } : {}),
  };
}

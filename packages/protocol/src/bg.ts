import { z } from 'zod';
import { phraseSchema } from './phrase.ts';

// Client-held background services on a user's computer (dev servers, watchers, long-running agents).
// They live outside the SSH execution channel's connection teardown so disconnects, session turns, and
// service restarts leave them running, while closing the owning client stops them cleanly.
export const MAX_BG_RUNNING = 16;
export const MAX_BG_SERVICES = 50;
// Full commands stay on the owning client and are fetched on demand via `bg.log` (`command: true`);
// broadcast `bg.offer` / `devices[].bg` summaries carry at most a 256-character preview so 16 concurrent
// running services always fit comfortably within `MAX_BG_OFFER_BYTES`.
export const MAX_BG_COMMAND_LENGTH = 16 * 1024;
export const MAX_BG_COMMAND_PREVIEW_LENGTH = 256;
export const MAX_BG_CWD_LENGTH = 1024;
export const MAX_BG_LOG_LINES = 1000;
// Combined UTF-8 byte budget for JSON-encoded `log`/`content` plus optional full `command`, keeping
// `bg.answer` and `bg.log` frames well under `MAX_FRAME_BYTES` (256 KiB).
export const MAX_BG_LOG_BYTES = 96 * 1024;
// UTF-8 byte budget for a serialized `bg.offer` frame (`JSON.stringify(offer)`). Exited records are evicted
// oldest-first when needed to stay within this budget.
export const MAX_BG_OFFER_BYTES = 160 * 1024;
export const BG_LOG_FILE_LIMIT = 8 * 1024 * 1024;

const utf8 = new TextEncoder();

export function jsonByteLength(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Truncates a command preview to at most `maxChars` UTF-16 code units without splitting surrogate pairs.
export function truncateBgCommandPreview(
  command: string,
  maxChars: number = MAX_BG_COMMAND_PREVIEW_LENGTH,
): { command: string; truncated: boolean } {
  if (command.length <= maxChars) return { command, truncated: false };
  if (maxChars <= 0) return { command: '', truncated: command.length > 0 };
  let end = maxChars;
  if (isHighSurrogate(command.charCodeAt(end - 1)) && isLowSurrogate(command.charCodeAt(end))) {
    end -= 1;
  }
  return { command: command.slice(0, end), truncated: true };
}

// Truncates `text` from the front (keeping the newest tail) so `JSON.stringify(result.text)` fits within
// `maxJsonBytes` UTF-8 bytes without splitting surrogate pairs or multibyte code points.
export function truncateBgLogTail(
  text: string,
  maxJsonBytes: number = MAX_BG_LOG_BYTES,
): { text: string; truncated: boolean } {
  if (jsonByteLength(text) <= maxJsonBytes) return { text, truncated: false };
  if (maxJsonBytes <= 2) return { text: '', truncated: text.length > 0 };
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const safe = mid < text.length && isLowSurrogate(text.charCodeAt(mid)) ? mid + 1 : mid;
    if (jsonByteLength(text.slice(safe)) <= maxJsonBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  const start = lo < text.length && isLowSurrogate(text.charCodeAt(lo)) ? lo + 1 : lo;
  return { text: text.slice(start), truncated: start > 0 };
}

// Service names double as log filenames under the client's data directory: forbid `..` as well as path
// separators so a name can never escape that directory.
export const bgServiceNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/)
  .refine((name) => !name.includes('..'), 'Background service name cannot contain ..');
export type BgServiceName = z.infer<typeof bgServiceNameSchema>;

const bgShellSchema = z.enum(['pwsh', 'bash', 'zsh']);
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const validCommandChars = (value: string) =>
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) && !LONE_SURROGATE_RE.test(value);
const noControlChars = (value: string) =>
  !/[\x00-\x1f\x7f]/.test(value) && !LONE_SURROGATE_RE.test(value);

export const bgCommandTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BG_COMMAND_LENGTH)
  .refine(validCommandChars, 'Command cannot contain control characters other than tab, LF, or CR');

export const bgCwdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BG_CWD_LENGTH)
  .refine(noControlChars, 'Working directory cannot contain control characters');

export const bgServiceStateSchema = z.enum(['running', 'exited', 'stopped']);
export type BgServiceState = z.infer<typeof bgServiceStateSchema>;

export const bgSessionOriginSchema = z
  .object({
    id: z.uuid(),
    title: z.string().max(120),
  })
  .strict();
export type BgSessionOrigin = z.infer<typeof bgSessionOriginSchema>;

export const bgServiceSummarySchema = z
  .object({
    name: bgServiceNameSchema,
    command: z.string().min(1).max(MAX_BG_COMMAND_PREVIEW_LENGTH).refine(validCommandChars),
    commandTruncated: z.literal(true).optional(),
    shell: bgShellSchema,
    cwd: z.string().min(1).max(MAX_BG_CWD_LENGTH).refine(noControlChars),
    session: bgSessionOriginSchema.optional(),
    state: bgServiceStateSchema,
    pid: z.number().int().positive().nullable(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
    exitCode: z.number().int().nullable(),
  })
  .strict();
export type BgServiceSummary = z.infer<typeof bgServiceSummarySchema>;

// Sent by the connection carrying the device's execution channel once `tunnel.ready` arrives and whenever
// any service starts, exits, stops, or is removed: always the full snapshot for that computer.
export const bgOfferSchema = z
  .object({
    type: z.literal('bg.offer'),
    services: z
      .array(bgServiceSummarySchema)
      .max(MAX_BG_SERVICES)
      .refine(
        (services) => new Set(services.map((service) => service.name)).size === services.length,
        'Duplicate background service names',
      ),
  })
  .strict()
  .refine(
    (offer) => jsonByteLength(offer) <= MAX_BG_OFFER_BYTES,
    `Encoded bg.offer exceeds ${MAX_BG_OFFER_BYTES} bytes`,
  );
export type BgOffer = z.infer<typeof bgOfferSchema>;

export const bgRequestActionSchema = z.enum(['run', 'stop', 'restart', 'log', 'rm']);
export type BgRequestAction = z.infer<typeof bgRequestActionSchema>;

// Sent by the server over the carrier's control connection to manage a background service on that computer.
export const bgRequestSchema = z
  .object({
    type: z.literal('bg.request'),
    requestId: z.uuid(),
    action: bgRequestActionSchema,
    name: bgServiceNameSchema,
    command: z.union([bgCommandTextSchema, z.literal(true)]).optional(),
    shell: bgShellSchema.optional(),
    cwd: bgCwdSchema.optional(),
    session: bgSessionOriginSchema.optional(),
    tail: z.number().int().min(1).max(MAX_BG_LOG_LINES).optional(),
    // Set when a desktop window initiates `bg.restart` directly, bypassing the Claude-facing start toggle.
    byUser: z.boolean().optional(),
  })
  .strict()
  .refine(
    (req) =>
      (req.byUser === undefined || req.action === 'restart') &&
      (req.action === 'run'
        ? typeof req.command === 'string' && req.tail === undefined
        : req.action === 'log'
          ? req.tail !== undefined &&
            (req.command === undefined || req.command === true) &&
            req.shell === undefined &&
            req.cwd === undefined &&
            req.session === undefined
          : req.command === undefined &&
            req.shell === undefined &&
            req.cwd === undefined &&
            req.session === undefined &&
            req.tail === undefined),
    'Invalid fields for background service action',
  );
export type BgRequest = z.infer<typeof bgRequestSchema>;

export const bgAnswerErrorCodeSchema = z.enum([
  'disabled',
  'already_running',
  'not_found',
  'still_running',
  'limit_reached',
  'invalid_shell',
  'invalid_cwd',
  'invalid_request',
  'spawn_failed',
]);
export type BgAnswerErrorCode = z.infer<typeof bgAnswerErrorCodeSchema>;

export const bgLogTextSchema = z
  .string()
  .refine(
    (value) => jsonByteLength(value) <= MAX_BG_LOG_BYTES,
    `Encoded log exceeds ${MAX_BG_LOG_BYTES} bytes`,
  );

const withinBgLogBudget = (log: string | undefined, command: string | undefined) =>
  (log !== undefined ? jsonByteLength(log) : 0) +
    (command !== undefined ? jsonByteLength(command) : 0) <=
  MAX_BG_LOG_BYTES;

export const bgAnswerSchema = z
  .object({
    type: z.literal('bg.answer'),
    requestId: z.uuid(),
    ok: z.boolean(),
    code: bgAnswerErrorCodeSchema.optional(),
    message: z.string().max(1000).optional(),
    phrase: phraseSchema.optional(),
    service: bgServiceSummarySchema.optional(),
    log: bgLogTextSchema.optional(),
    truncated: z.boolean().optional(),
    command: bgCommandTextSchema.optional(),
  })
  .strict()
  .refine(
    (ans) => withinBgLogBudget(ans.log, ans.command),
    `Encoded log and command exceed ${MAX_BG_LOG_BYTES} bytes`,
  );
export type BgAnswer = z.infer<typeof bgAnswerSchema>;

const windowTarget = { requestId: z.uuid(), deviceId: z.uuid(), name: bgServiceNameSchema };

// Window commands for viewing logs, stopping/restarting a service, or clearing an exited record.
// Browser and mobile connections are restricted by `web-commands.ts` to viewing (`bg.log`) and stopping (`bg.stop`).
export const bgCommandSchemas = [
  z.object({ type: z.literal('bg.stop'), ...windowTarget }).strict(),
  z.object({ type: z.literal('bg.restart'), ...windowTarget }).strict(),
  z
    .object({
      type: z.literal('bg.log'),
      ...windowTarget,
      tail: z.number().int().min(1).max(MAX_BG_LOG_LINES).default(200),
      command: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal('bg.rm'), ...windowTarget }).strict(),
] as const;

export const bgMessageSchemas = [
  bgRequestSchema,
  z
    .object({
      type: z.literal('bg.log'),
      requestId: z.uuid(),
      deviceId: z.uuid(),
      name: bgServiceNameSchema,
      content: bgLogTextSchema,
      truncated: z.boolean(),
      command: bgCommandTextSchema.optional(),
    })
    .strict()
    .refine(
      (msg) => withinBgLogBudget(msg.content, msg.command),
      `Encoded log and command exceed ${MAX_BG_LOG_BYTES} bytes`,
    ),
] as const;

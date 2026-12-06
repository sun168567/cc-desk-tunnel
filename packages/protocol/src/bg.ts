import { z } from 'zod';
import { phraseSchema } from './phrase.ts';

// Client-held background services on a user's computer (dev servers, watchers, long-running agents).
// They live outside the SSH execution channel's connection teardown so disconnects, session turns, and
// service restarts leave them running, while closing the owning client stops them cleanly.
export const MAX_BG_RUNNING = 16;
export const MAX_BG_SERVICES = 50;
export const MAX_BG_COMMAND_LENGTH = 2048;
export const MAX_BG_CWD_LENGTH = 1024;
export const MAX_BG_LOG_LINES = 1000;
export const MAX_BG_LOG_BYTES = 128 * 1024;
export const BG_LOG_FILE_LIMIT = 8 * 1024 * 1024;

// Service names double as log filenames under the client's data directory: forbid `..` as well as path
// separators so a name can never escape that directory.
export const bgServiceNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/)
  .refine((name) => !name.includes('..'), 'Background service name cannot contain ..');
export type BgServiceName = z.infer<typeof bgServiceNameSchema>;

const bgShellSchema = z.enum(['pwsh', 'bash', 'zsh']);
const noNul = (value: string) => !value.includes('\0');

export const bgCommandTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BG_COMMAND_LENGTH)
  .refine(noNul, 'Command cannot contain NUL');

export const bgCwdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BG_CWD_LENGTH)
  .refine(noNul, 'Working directory cannot contain NUL');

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
    command: z.string().min(1).max(MAX_BG_COMMAND_LENGTH).refine(noNul),
    shell: bgShellSchema,
    cwd: z.string().min(1).max(MAX_BG_CWD_LENGTH).refine(noNul),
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
  .strict();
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
    command: bgCommandTextSchema.optional(),
    shell: bgShellSchema.optional(),
    cwd: bgCwdSchema.optional(),
    session: bgSessionOriginSchema.optional(),
    tail: z.number().int().min(1).max(MAX_BG_LOG_LINES).optional(),
  })
  .strict()
  .refine(
    (req) =>
      req.action === 'run'
        ? req.command !== undefined && req.tail === undefined
        : req.command === undefined &&
          req.shell === undefined &&
          req.cwd === undefined &&
          req.session === undefined &&
          (req.action === 'log' ? req.tail !== undefined : req.tail === undefined),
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

export const bgAnswerSchema = z
  .object({
    type: z.literal('bg.answer'),
    requestId: z.uuid(),
    ok: z.boolean(),
    code: bgAnswerErrorCodeSchema.optional(),
    message: z.string().max(1000).optional(),
    phrase: phraseSchema.optional(),
    service: bgServiceSummarySchema.optional(),
    log: z.string().max(MAX_BG_LOG_BYTES).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type BgAnswer = z.infer<typeof bgAnswerSchema>;

const windowTarget = { requestId: z.uuid(), deviceId: z.uuid(), name: bgServiceNameSchema };

// Window commands for viewing logs, stopping a running service, or clearing an exited record.
// Browser and mobile connections are restricted by `web-commands.ts` to viewing (`bg.log`) and stopping (`bg.stop`).
export const bgCommandSchemas = [
  z.object({ type: z.literal('bg.stop'), ...windowTarget }).strict(),
  z
    .object({
      type: z.literal('bg.log'),
      ...windowTarget,
      tail: z.number().int().min(1).max(MAX_BG_LOG_LINES).default(200),
    })
    .strict(),
  z.object({ type: z.literal('bg.rm'), ...windowTarget }).strict(),
] as const;

export const bgMessageSchemas = [
  bgRequestSchema,
  z.object({
    type: z.literal('bg.log'),
    requestId: z.uuid(),
    deviceId: z.uuid(),
    name: bgServiceNameSchema,
    content: z.string().max(MAX_BG_LOG_BYTES),
    truncated: z.boolean(),
  }),
] as const;

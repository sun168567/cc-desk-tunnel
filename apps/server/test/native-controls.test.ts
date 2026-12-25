import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Query, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AccountQuota } from '@cc-desk-tunnel/protocol';
import {
  nativeCapabilities,
  nativeMetrics,
  loginOf,
  observedQuota,
  ObservedQuotas,
  Quotas,
  statusLineQuota,
  unexpired,
  resultUsage,
} from '../src/native-controls.ts';

test('native model and account mapping preserves capability boundaries and does not pass through secrets', () => {
  const capabilities = nativeCapabilities(
    [
      {
        value: 'sonnet',
        displayName: 'Sonnet',
        description: 'native',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high'],
      },
    ],
    {
      email: 'test@example.invalid',
      apiProvider: 'firstParty',
      apiKeySource: 'environment',
      secret: 'must-not-leave-sdk',
    } as never,
    [
      { name: 'compact', description: 'Compact', argumentHint: '' },
      { name: 'context', description: 'Context', argumentHint: '' },
    ],
    'deepseek-chat',
  );
  assert.ok(capabilities.type === 'native.capabilities');
  assert.equal(capabilities.models[0].source, 'configured');
  assert.deepEqual(capabilities.models[0].supportedEffortLevels, []);
  assert.deepEqual(capabilities.models[1].supportedEffortLevels, ['low', 'high']);
  assert.equal(JSON.stringify(capabilities).includes('must-not-leave-sdk'), false);
});

test('commands go with what they do and take, without those bound to the CLI terminal', () => {
  const event = nativeCapabilities(
    [],
    {},
    [
      { name: 'review', description: 'Review a pull request', argumentHint: '<pr>' },
      { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost', 'stats'] },
      { name: 'statusline', description: 'Set up the status line', argumentHint: '' },
    ],
    undefined,
    ['statusline'],
  );
  assert.ok(event.type === 'native.capabilities');
  assert.deepEqual(event.commands, ['review', 'usage']);
  assert.deepEqual(event.commandDetails, [
    { name: 'review', description: 'Review a pull request', argumentHint: '<pr>' },
    { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost', 'stats'] },
  ]);
});

test('context comes from the native summary and is distinct from cumulative usage totals', async () => {
  let detail: unknown, skip: unknown;
  const query = {
    async getContextUsage(options: unknown) {
      detail = options;
      return {
        model: 'test',
        totalTokens: 2500,
        rawMaxTokens: 10000,
        percentage: 25,
        categories: [{ id: 'messages', name: 'Messages', tokens: 2500, kind: 'used' }],
      };
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(options: unknown) {
      skip = options;
      return { rate_limits_available: false, rate_limits: null };
    },
  } as unknown as Query;
  const result = {
    total_cost_usd: 0.5,
    modelUsage: {
      test: {
        inputTokens: 100000,
        outputTokens: 500,
        cacheReadInputTokens: 1000,
        cacheCreationInputTokens: 500,
        cacheCreationEphemeral1hInputTokens: 400,
        cacheCreationEphemeral5mInputTokens: 50,
      },
    },
  } as unknown as SDKResultMessage;
  const quotas = new Quotas();
  const metrics = await nativeMetrics(query, result, {
    quota: (query) => quotas.through('', query, { asked: true }),
  });
  assert.ok(metrics.type === 'native.metrics');
  assert.equal(metrics.context?.usedTokens, 2500);
  assert.deepEqual(metrics.context?.categories, [
    { id: 'messages', name: 'Messages', tokens: 2500, kind: 'used' },
  ]);
  assert.equal(metrics.usage?.cacheWrite1hTokens, 400);
  assert.equal(metrics.usage?.cacheWrite5mTokens, 50);
  assert.equal(metrics.context?.percentage, 25);
  assert.equal(metrics.usage?.inputTokens, 100000);
  assert.equal(metrics.usage?.costUsd, 0.5);
  assert.deepEqual(detail, { detail: 'summary' });
  assert.deepEqual(skip, { skipBehaviors: true });
  // The plan quota is the account's: the service holds it, and the session's figures do not carry it.
  assert.equal('rateLimits' in metrics, false);
  const { rateLimits } = quotas.current();
  assert.equal(rateLimits?.available, false);
  assert.deepEqual(rateLimits?.windows, []);
  assert.ok(rateLimits?.measuredAt);
});

test('unavailable native telemetry stays unavailable rather than fabricating quotas or context', async () => {
  const query = {
    async getContextUsage() {
      throw new Error('unsupported');
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      throw new Error('unavailable');
    },
  } as unknown as Query;
  const quotas = new Quotas();
  const metrics = await nativeMetrics(query, undefined, {
    quota: (query) => quotas.through('', query, { asked: true }),
  });
  assert.deepEqual(metrics, {
    type: 'native.metrics',
    context: null,
    usage: null,
    errors: { context: { key: 'service:status.readFailed' } },
  });
  assert.deepEqual(quotas.current(), {
    rateLimits: null,
    error: { key: 'service:status.readFailed' },
  });
  assert.equal(resultUsage({} as SDKResultMessage), null);
});

test('optional native telemetry has a bounded wait and cannot hold a completed turn indefinitely', async () => {
  const query = {
    getContextUsage() {
      return new Promise(() => {});
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return { rate_limits_available: false, rate_limits: null };
    },
  } as unknown as Query;
  const quotas = new Quotas();
  const metrics = await nativeMetrics(query, undefined, {
    timeoutMs: 10,
    quota: (query) => quotas.through('', query, { asked: true, timeoutMs: 10 }),
  });
  assert.ok(metrics.type === 'native.metrics');
  assert.equal(metrics.context, null);
  assert.equal(quotas.current().rateLimits?.available, false);
  assert.deepEqual(quotas.current().rateLimits?.windows, []);
  assert.deepEqual(metrics.errors?.context, { key: 'service:status.readTimeout' });
});

test('native additive quota arrays cannot hide all account and context metrics', async () => {
  const query = {
    async getContextUsage() {
      return {
        model: 'opus',
        totalTokens: 1000,
        rawMaxTokens: 1000000,
        percentage: 0.1,
        categories: [],
      };
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return {
        rate_limits_available: true,
        session: {
          total_cost_usd: 0.3,
          model_usage: {
            opus: {
              inputTokens: 100,
              outputTokens: 20,
              cacheReadInputTokens: 30,
              cacheCreationInputTokens: 40,
            },
          },
        },
        rate_limits: {
          five_hour: { utilization: 3, resets_at: '2026-10-03T02:00:00Z' },
          seven_day: { utilization: 0, resets_at: '2026-10-10T02:00:00Z' },
          limits: [{ type: 'five_hour', status: 'allowed', utilization: 0.03 }],
          spend: { balance: 0 },
          future: [1, 2, 3],
        },
      };
    },
  } as unknown as Query;
  const now = Date.parse('2026-10-03T00:00:00Z');
  const quotas = new Quotas();
  const metrics = await nativeMetrics(query, undefined, {
    quota: (query) => quotas.through('', query, { asked: true, now }),
  });
  assert.ok(metrics.type === 'native.metrics');
  assert.equal(metrics.context?.windowTokens, 1000000);
  assert.equal(metrics.usage?.inputTokens, 100);
  assert.equal(quotas.current(now).rateLimits?.windows.length, 2);
  assert.equal(quotas.current(now).rateLimits?.windows[0].utilization, 3);
});

test('the service reads the quota once a minute for every run under a login, and only while it is wanted', async () => {
  let reads = 0,
    spent = 0;
  let answer = () => {};
  const query = {
    async getContextUsage() {
      throw new Error('unsupported');
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      reads++;
      await new Promise<void>((resolve) => (answer = resolve));
      return {
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 24, resets_at: '2026-10-05T20:20:00Z' } },
        session: { total_cost_usd: ++spent, model_usage: {} },
      };
    },
  } as unknown as Query;
  // The CLI is asked a moment after the read starts.
  const settle = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    answer();
  };
  const quotas = new Quotas(60_000);
  const first = quotas.through('a', query, { now: 0 });
  const joined = quotas.through('a', query, { now: 10, asked: true });
  await settle();
  assert.equal((await first).usage?.session?.total_cost_usd, 1);
  assert.equal((await joined).usage, undefined, 'a read under way is waited for, not repeated');
  assert.equal((await joined).rateLimits?.windows[0]?.utilization, 24);
  assert.equal((await quotas.through('a', query, { now: 30_000 })).usage, undefined);
  assert.equal(reads, 1, 'one read a minute serves every run');
  const other = quotas.through('b', query, { now: 30_000 });
  await settle();
  await other;
  assert.equal(reads, 2, 'another login has its own');
  quotas.wanted = () => false;
  assert.equal((await quotas.through('a', query, { now: 120_000 })).usage, undefined);
  assert.equal(reads, 2, 'no client wants it kept current');
  const asked = quotas.through('a', query, { now: 120_000, asked: true });
  await settle();
  assert.ok((await asked).usage, 'the user asked');
  assert.equal(reads, 3);
  // Totals come only with this CLI's own answer; otherwise the session keeps those it had.
  const previous = {
    costUsd: 9,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    measuredAt: '2026-10-03T00:00:00Z',
  };
  const kept = await nativeMetrics(query, undefined, {
    quota: (query) => quotas.through('a', query, { now: 130_000 }),
    previous,
  });
  assert.ok(kept.type === 'native.metrics');
  assert.deepEqual(kept.usage, previous);
  assert.equal(quotas.current(130_000).rateLimits?.windows[0]?.utilization, 24);
});

test('a resolved native model remains native instead of appearing as provider configuration', () => {
  const event = nativeCapabilities(
    [
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus',
        description: 'native',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'xhigh'],
      },
    ],
    {},
    [],
    'claude-opus-5-5',
  );
  assert.ok(event.type === 'native.capabilities');
  assert.equal(event.models.length, 1);
  assert.equal(event.models[0].source, 'native');
  assert.equal(event.models[0].resolvedModel, 'claude-opus-5-5');
});

test('new models and their effort levels pass through the native catalog without a host allowlist', () => {
  const models = [
    {
      value: 'haiku',
      resolvedModel: 'claude-haiku-5-5',
      displayName: 'Haiku',
      description: 'native',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as const,
    },
    { value: 'future-native-model', displayName: 'New model', description: 'native' },
  ];
  const result = nativeCapabilities(models as never, {}, [], 'claude-haiku-5-5');
  assert.ok(result.type === 'native.capabilities');
  assert.deepEqual(
    result.models.map(({ value }) => value),
    ['haiku', 'future-native-model'],
  );
  assert.equal(result.models[0].resolvedModel, 'claude-haiku-5-5');
  assert.deepEqual(result.models[0].supportedEffortLevels, [
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);
});

test('native quota windows retain reset times and per-model rows without exposing spend credentials', async () => {
  const query = {
    async getContextUsage() {
      return null;
    },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 37, resets_at: '2026-10-02T15:00:00Z' },
          seven_day: { utilization: 12, resets_at: '2026-10-09T15:00:00Z' },
          model_scoped: [
            { display_name: 'Fable', utilization: 41, resets_at: '2026-10-09T15:00:00Z' },
            { display_name: 'Test model', utilization: null, resets_at: null },
          ],
          extra_usage: { is_enabled: true, used_credits: 1234 },
        },
      };
    },
  } as unknown as Query;
  const now = Date.parse('2026-10-02T00:00:00Z');
  const quotas = new Quotas();
  await nativeMetrics(query, undefined, {
    quota: (query) => quotas.through('', query, { asked: true, now }),
  });
  assert.deepEqual(quotas.current(now).rateLimits?.windows, [
    { name: 'five_hour', utilization: 37, resetsAt: '2026-10-02T15:00:00Z' },
    { name: 'seven_day', utilization: 12, resetsAt: '2026-10-09T15:00:00Z' },
    { name: 'seven_day:Fable', utilization: 41, resetsAt: '2026-10-09T15:00:00Z' },
    { name: 'seven_day:Test model', utilization: null, resetsAt: null },
  ]);
});

// As a CLAUDE_CODE_OAUTH_TOKEN login of CLI 2.1.293 passes it on.
const rateLimitEvent = (info: Record<string, unknown>) =>
  ({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' }) as never;
const unified = rateLimitEvent({
  status: 'allowed',
  resetsAt: 1792942200,
  rateLimitType: 'five_hour',
  overageStatus: 'rejected',
  isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.02, resetsAt: 1792942200 },
    seven_day: { utilization: 0.44, resetsAt: 1793325600 },
  },
});

test('an account is out of quota while its replies are refused by an account-wide limit, until the reset', () => {
  const quotas = new Quotas();
  assert.equal(quotas.exhausted(0), false, 'nothing heard');
  const refused = (info: Record<string, unknown>, at = 0) =>
    quotas.observe('a', rateLimitEvent({ status: 'rejected', ...info }), at);
  refused({ rateLimitType: 'five_hour', resetsAt: 10 });
  assert.equal(quotas.exhausted(0), true, 'a refusal need not carry utilization');
  assert.equal(quotas.exhausted(10_000), false, 'the reset has come');
  refused({});
  assert.equal(
    quotas.exhausted(1e12),
    true,
    'a refusal without a reset holds until the next event',
  );
  refused({ rateLimitType: 'seven_day_overage_included', resetsAt: 10 });
  assert.equal(quotas.exhausted(0), false, "one model's weekly limit leaves the others");
  refused({ rateLimitType: 'five_hour', resetsAt: 10, overageStatus: 'allowed' });
  assert.equal(quotas.exhausted(0), false, 'extra usage carries on');
  refused({ rateLimitType: 'five_hour', resetsAt: 10, overageStatus: 'rejected' });
  assert.equal(quotas.exhausted(0), true, 'extra usage refused too');
  refused({ rateLimitType: 'overage', overageResetsAt: 30 });
  assert.equal(quotas.exhausted(20_000), true);
  quotas.observe(
    'a',
    rateLimitEvent({
      status: 'allowed_warning',
      unifiedWindows: { five_hour: { utilization: 1.02, resetsAt: 20 } },
    }),
    0,
  );
  assert.equal(quotas.exhausted(0), false, 'a reply let through past a full window is not refused');
  quotas.observe('b', rateLimitEvent({ status: 'allowed' }), 0);
  refused({ rateLimitType: 'five_hour', resetsAt: 10 });
  quotas.observe('b', rateLimitEvent({ status: 'allowed' }), 0);
  assert.equal(quotas.exhausted(0), false, 'another login is told apart');
  quotas.clear();
  refused({ rateLimitType: 'five_hour', resetsAt: 10 });
  quotas.clear();
  assert.equal(quotas.exhausted(0), false, 'a new sign-in keeps nothing of the old');
});

test('a reading later than the last refusal decides by its windows, so an early reset counts', () => {
  const window = (utilization: number, resetsAt = 3_600) => [
    { name: 'five_hour', utilization, resetsAt: new Date(resetsAt * 1000).toISOString() },
  ];
  const quotas = new Quotas();
  quotas.observe(
    'a',
    rateLimitEvent({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 3_600 }),
    0,
  );
  assert.equal(quotas.exhausted(1), true);
  quotas.observeTerminal(window(100), 1_000);
  assert.equal(quotas.exhausted(1_000), true, 'a terminal shows the window used up');
  quotas.observeTerminal(window(3, 18_000), 2_000);
  assert.equal(quotas.exhausted(2_000), false, 'reset early, as by a reset card');
  const terminal = new Quotas();
  terminal.observeTerminal(window(100), 0);
  assert.equal(terminal.exhausted(0), true, 'a terminal alone, with no event heard');
  assert.equal(terminal.exhausted(3_600_000), false, 'the window has reset');
});

test('the quota the CLI passes on in its stream becomes the windows of its own reading', () => {
  assert.deepEqual(observedQuota(unified, null, 0), {
    windows: [
      { name: 'five_hour', utilization: 2, resetsAt: '2026-10-25T15:30:00.000Z' },
      { name: 'seven_day', utilization: 44, resetsAt: '2026-10-30T02:00:00.000Z' },
    ],
    measuredAt: new Date(0).toISOString(),
  });
});

test('an event for one window keeps the last reading of the others', () => {
  const first = observedQuota(unified, null, 0);
  const next = observedQuota(
    rateLimitEvent({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.57 }),
    first,
    1000,
  );
  assert.deepEqual(
    next?.windows.map(({ name, utilization }) => [name, utilization]),
    [
      ['five_hour', 2],
      ['seven_day', 57],
    ],
  );
  assert.equal(
    observedQuota(rateLimitEvent({ status: 'allowed', rateLimitType: 'overage' }), first),
    null,
  );
  assert.equal(observedQuota(rateLimitEvent({ status: 'allowed' }), null), null);
});

test('the weekly window of the models counted apart keeps its own name, since the replies do not name the models', () => {
  const event = rateLimitEvent({
    status: 'allowed',
    unifiedWindows: {
      seven_day: { utilization: 0.44, resetsAt: 1793325600 },
      seven_day_overage_included: { utilization: 0.6, resetsAt: 1793325600 },
    },
  });
  assert.deepEqual(
    observedQuota(event, null, 0)?.windows.map(({ name }) => name),
    ['seven_day', 'seven_day_overage_included'],
  );
});

test('readings are kept by login: another one neither sees nor overwrites them', () => {
  const quotas = new ObservedQuotas();
  quotas.observe('token', unified, 0);
  assert.equal(quotas.of('api key'), null);
  // A run left under an earlier login goes on reporting; the reading of the one signed in now stands.
  quotas.observe(
    'earlier',
    rateLimitEvent({
      status: 'allowed',
      unifiedWindows: { seven_day: { utilization: 0.9, resetsAt: 1793325600 } },
    }),
    1,
  );
  assert.deepEqual(
    quotas.of('token')?.windows.map(({ name, utilization }) => [name, utilization]),
    [
      ['five_hour', 2],
      ['seven_day', 44],
    ],
  );
  assert.equal(quotas.of('earlier')?.windows[0]?.utilization, 90);
  // An event that says nothing of the windows leaves the reading as it was.
  quotas.observe('token', rateLimitEvent({ status: 'allowed', rateLimitType: 'overage' }), 2);
  assert.equal(quotas.of('token')?.measuredAt, new Date(0).toISOString());
});

test('a window drops out of the reading once its reset time has passed', () => {
  const observed = observedQuota(unified, null, 0);
  const between = Date.parse('2026-10-27T00:00:00Z');
  assert.deepEqual(
    unexpired(observed, between)?.windows.map(({ name }) => name),
    ['seven_day'],
  );
  assert.equal(unexpired(observed, Date.parse('2026-10-30T02:00:00Z')), null);
  assert.equal(unexpired(null), null);
});

test('another login, an API key or a different account, is told apart from the one the reading came from', () => {
  const token = { apiProvider: 'firstParty', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' } as const;
  assert.equal(loginOf(token), loginOf({ ...token }));
  assert.notEqual(
    loginOf(token),
    loginOf({ apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' }),
  );
  assert.notEqual(
    loginOf({ ...token, email: 'a@example.com' }),
    loginOf({ ...token, email: 'b@example.com' }),
  );
});

test('what the replies carry stands in where the quota is not read or does not apply', async () => {
  const query = (available: boolean) =>
    ({
      async getContextUsage() {
        throw new Error('unsupported');
      },
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
        return {
          rate_limits_available: available,
          rate_limits: available
            ? { five_hour: { utilization: 7, resets_at: '2026-10-03T02:00:00Z' } }
            : null,
        };
      },
    }) as unknown as Query;
  const now = Date.now();
  const later = Math.floor(now / 1000) + 3600;
  const event = (utilization: number, resetsAt = later) =>
    rateLimitEvent({ status: 'allowed', unifiedWindows: { five_hour: { utilization, resetsAt } } });
  // Not read: only what the replies carried, or nothing.
  const passive = new Quotas();
  passive.wanted = () => false;
  assert.equal((await passive.through('a', query(true), { now })).rateLimits, null);
  passive.observe('a', event(0.02), now);
  const carried = (await passive.through('a', query(true), { now })).rateLimits;
  assert.deepEqual(carried?.windows, [
    { name: 'five_hour', utilization: 2, resetsAt: new Date(later * 1000).toISOString() },
  ]);
  // The CLI says the plan quota does not apply, as with a long-lived token: the replies stand in.
  const token = new Quotas();
  token.observe('a', event(0.02), now);
  assert.equal((await token.through('a', query(false), { now })).rateLimits?.available, true);
  // A new setup token may have the same public identity. Its old readings must not survive an account change.
  token.clear();
  assert.equal(token.of('a', now), null);
  assert.equal((await token.through('a', query(false), { now })).rateLimits?.available, false);
  // A reading whose windows have all reset leaves the native answer as it is.
  const stale = new Quotas();
  stale.observe('a', event(0.9, later - 7200), now);
  assert.equal((await stale.through('a', query(false), { now })).rateLimits?.available, false);
  // The replies since a read replace its windows at once; the rows only a read gives stay.
  const read = new Quotas();
  read.observe('a', event(0.02), now - 1000);
  const withModels = {
    ...query(true),
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 7, resets_at: new Date(later * 1000).toISOString() },
          model_scoped: [{ display_name: 'Fable', utilization: 3, resets_at: null }],
        },
      };
    },
  } as unknown as Query;
  assert.deepEqual(
    (await read.through('a', withModels, { now })).rateLimits?.windows.map(
      (window) => window.utilization,
    ),
    [7, 3],
    'replies older than the read do not replace it',
  );
  read.observe('a', event(0.5), now + 1000);
  assert.deepEqual(
    read.of('a', now + 1000)?.windows.map((window) => [window.name, window.utilization]),
    [
      ['five_hour', 50],
      ['seven_day:Fable', 3],
    ],
  );
  assert.equal(read.of('a', now + 1000)?.measuredAt, new Date(now + 1000).toISOString());
});

test("a terminal's status line carries the session and weekly windows of its replies", () => {
  assert.deepEqual(
    statusLineQuota({
      rate_limits: {
        five_hour: { used_percentage: 23.5, resets_at: 1793325600 },
        seven_day: { used_percentage: 41 },
        spend_limit: { used_percentage: 90, resets_at: 1793325600 },
      },
    }),
    [{ name: 'five_hour', utilization: 23.5, resetsAt: new Date(1793325600 * 1000).toISOString() }],
  );
  assert.deepEqual(statusLineQuota({ model: {} }), []);
  assert.deepEqual(statusLineQuota(null), []);
});

test('what a terminal shows goes to the login last seen, or to the first one seen after it', async () => {
  const now = Date.now();
  const later = new Date(now + 3600_000).toISOString();
  const window = (utilization: number) => [{ name: 'five_hour', utilization, resetsAt: later }];
  const query = {
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return { rate_limits_available: false, rate_limits: null };
    },
  } as unknown as Query;
  // Heard before any run or read: it becomes the first login's.
  const early = new Quotas();
  early.observeTerminal(window(5), now);
  assert.deepEqual(early.current(now).rateLimits?.windows, window(5));
  assert.deepEqual((await early.through('a', query, { now })).rateLimits?.windows, window(5));
  // Heard after: the login seen last, whose replies' windows it brings up to date.
  const known = new Quotas();
  known.wanted = () => false;
  known.observe(
    'a',
    rateLimitEvent({
      status: 'allowed',
      unifiedWindows: { five_hour: { utilization: 0.02, resetsAt: Date.parse(later) / 1000 } },
    }),
    now - 1000,
  );
  known.observeTerminal(window(9), now);
  assert.deepEqual((await known.through('a', query, { now })).rateLimits?.windows, window(9));
});

test('the service is told of the quota each time it stands otherwise, and only then', async () => {
  const now = Date.now();
  const later = new Date(now + 3600_000).toISOString();
  const told: unknown[] = [];
  const quotas = new Quotas();
  quotas.changed = (quota) => told.push(quota);
  const window = (utilization: number) => [{ name: 'five_hour', utilization, resetsAt: later }];
  quotas.observeTerminal(window(5), now);
  quotas.observeTerminal(window(5), now);
  assert.equal(told.length, 1, 'the same reading at the same time is not told again');
  quotas.observeTerminal(window(6), now + 1000);
  assert.equal(told.length, 2);
  // A read that fails keeps the reading and says why.
  const failing = {
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      throw new Error('unavailable');
    },
  } as unknown as Query;
  await quotas.through('', failing, { asked: true, now: now + 2000 });
  assert.deepEqual(told.at(-1), {
    rateLimits: {
      available: true,
      windows: window(6),
      measuredAt: new Date(now + 1000).toISOString(),
    },
    error: { key: 'service:status.readFailed' },
  });
  // Signing out leaves nothing to show.
  quotas.clear();
  assert.deepEqual(told.at(-1), { rateLimits: null });
});

test('a read that brings no quota says why, to whoever waited for it as well', async () => {
  const usage =
    (read: () => Promise<unknown>) =>
    (asked = true) => {
      const quotas = new Quotas();
      const query = {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: read,
      } as unknown as Query;
      return Promise.all([
        quotas.through('a', query, { asked, timeoutMs: 20 }),
        quotas.through('a', query, { asked: true, timeoutMs: 20 }),
      ]).then((answers) => ({ quotas, reasons: answers.map((answer) => answer.error?.key) }));
    };
  const none = await usage(async () => ({ rate_limits_available: false, rate_limits: null }))();
  assert.deepEqual(none.reasons, Array(2).fill('service:status.quotaNotApplicable'));
  assert.equal(none.quotas.current().error, undefined, 'the read itself did not fail');
  const failed = await usage(async () => {
    throw new Error('unavailable');
  })(false);
  assert.deepEqual(failed.reasons, Array(2).fill('service:status.readFailed'));
  const stalled = await usage(() => new Promise(() => {}))(false);
  assert.deepEqual(stalled.reasons, Array(2).fill('service:status.readTimeout'));
  const read = await usage(async () => ({
    rate_limits_available: true,
    rate_limits: { seven_day: { utilization: 3, resets_at: null } },
  }))();
  assert.deepEqual(read.reasons, [undefined, undefined]);
});

test('each reading is reported as its source gave it, before the quota made of them', async () => {
  const now = Date.now();
  const later = new Date(Math.ceil(now / 1000) * 1000 + 3600_000).toISOString();
  const row = (name: string, utilization: number) => ({ name, utilization, resetsAt: later });
  const heard: unknown[] = [];
  const quotas = new Quotas();
  quotas.reported = (reading) => heard.push(reading);
  quotas.changed = () => heard.push('changed');
  const at = (ms: number) => new Date(now + ms).toISOString();
  quotas.observe(
    'a',
    rateLimitEvent({
      status: 'allowed',
      rateLimitType: 'seven_day',
      utilization: 0.4,
      resetsAt: Date.parse(later) / 1000,
    }),
    now,
  );
  quotas.observeTerminal([row('five_hour', 5)], now + 1000);
  const query = {
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return {
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 6, resets_at: later } },
      };
    },
  } as unknown as Query;
  await quotas.through('a', query, { now: now + 2000 });
  // An event of the account's state alone, without a figure, is no reading.
  quotas.observe('a', rateLimitEvent({ status: 'allowed' }), now + 3000);
  const failing = {
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      throw new Error('unavailable');
    },
  } as unknown as Query;
  await quotas.through('a', failing, { asked: true, now: now + 4000 });
  assert.deepEqual(heard, [
    { source: 'reply', windows: [row('seven_day', 40)], measuredAt: at(0) },
    'changed',
    { source: 'terminal', windows: [row('five_hour', 5)], measuredAt: at(1000) },
    'changed',
    { source: 'query', windows: [row('five_hour', 6)], measuredAt: at(2000) },
    'changed',
    { source: 'query', windows: [], measuredAt: at(4000), error: 'service:status.readFailed' },
    'changed',
  ]);
});

test('a window that resets is dropped and told of when its reset time comes, without a reply or a read', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-10-08T12:00:00Z') });
  const now = Date.now();
  const told: AccountQuota[] = [];
  const quotas = new Quotas();
  quotas.changed = (quota) => told.push(quota);
  quotas.observeTerminal(
    [
      { name: 'five_hour', utilization: 80, resetsAt: new Date(now + 60_000).toISOString() },
      { name: 'seven_day', utilization: 30, resetsAt: new Date(now + 86_400_000).toISOString() },
    ],
    now,
  );
  assert.equal(told.at(-1)?.rateLimits?.windows.length, 2);
  t.mock.timers.tick(61_000);
  assert.deepEqual(
    told.at(-1)?.rateLimits?.windows.map((window) => window.name),
    ['seven_day'],
  );
});

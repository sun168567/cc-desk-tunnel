import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSession, login, screenshots, send, settled } from './helpers.ts';

const TERM = 'dev/built-in-browser';
type Payload = Record<string, unknown>;

// A command's long output, the term on one line deep inside it.
const longOutput = (n: number, at: number) =>
  Array.from({ length: 300 }, (_, line) =>
    line === at
      ? `e2b9550 Merge pull request #${n} from sun/${TERM}`
      : `${n}-${line} 0fc375a 版本号与变更记录`,
  ).join('\n');
const user = (text: string): Payload => ({
  type: 'message.user',
  messageId: randomUUID(),
  text,
  scenario: 'chat',
});
const reply = (text: string): Payload => ({ type: 'text.delta', messageId: randomUUID(), text });
const thinking = (text: string): Payload => ({
  type: 'thinking.delta',
  messageId: randomUUID(),
  text,
});
const tool = (input: string, output: string, name = 'Bash'): Payload[] => {
  const toolId = randomUUID();
  return [
    { type: 'tool.requested', toolId, name, input, target: 'Windows' },
    { type: 'tool.result', toolId, status: 'completed', output, exitCode: 0 },
  ];
};

// Writes runs into the session's history as the service keeps it, then opens the session again.
async function seed(page: Page, title: string, runs: Payload[][]) {
  const db = new DatabaseSync(resolve('.local/ui-test/sessions/sessions.sqlite'));
  try {
    const session = JSON.parse(
      String(
        db
          .prepare("SELECT metadata FROM sessions WHERE json_extract(metadata, '$.title') = ?")
          .get(title)!.metadata,
      ),
    );
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)');
    db.exec('BEGIN');
    let sequence = 0;
    runs.forEach((payloads, i) => {
      const runId = randomUUID();
      const createdAt = new Date(Date.now() - (runs.length - i) * 60000).toISOString();
      for (const payload of [
        ...payloads,
        { type: 'run.status', status: 'completed', connectionId: randomUUID() },
      ]) {
        sequence++;
        insert.run(
          session.id,
          sequence,
          runId,
          JSON.stringify({ sessionId: session.id, runId, sequence, createdAt, payload }),
        );
      }
    });
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  await page.reload();
  await login(page);
  await page.locator('.session-select').filter({ hasText: title }).click();
}

const box = (page: Page) => page.getByLabel('查找对话内容', { exact: true });
const count = (page: Page) => page.locator('.find-count');
async function scopeTo(page: Page, choice: '搜索全部内容' | '只搜对话正文') {
  await page.getByRole('button', { name: /^搜索范围/ }).click();
  await page.getByRole('menuitem', { name: choice, exact: true }).click();
}

// Where the current match is drawn: inside the window and every box that clips it, and the topmost thing there.
// Says why when it is not, for a failure to tell.
const currentShown = (page: Page) =>
  page.evaluate(() => {
    const [range] = [...(CSS.highlights.get('conversation-current') ?? [])] as Range[];
    if (!range) return 'no current match';
    if (!range.startContainer.isConnected) return 'current match is detached';
    if (!(CSS.highlights.get('conversation-current')!.priority > 0)) return 'not drawn on top';
    const rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height) return 'current match has no box';
    let clip = { top: 0, left: 0, bottom: innerHeight, right: innerWidth };
    for (
      let element = range.startContainer.parentElement;
      element;
      element = element.parentElement
    ) {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden')
        return 'inside something hidden';
      if (style.maskImage !== 'none') return 'under a mask';
      if (style.overflowX !== 'visible' || style.overflowY !== 'visible') {
        const box = element.getBoundingClientRect();
        const top = box.top + element.clientTop;
        const left = box.left + element.clientLeft;
        clip = {
          top: Math.max(clip.top, top),
          left: Math.max(clip.left, left),
          bottom: Math.min(clip.bottom, top + element.clientHeight),
          right: Math.min(clip.right, left + element.clientWidth),
        };
      }
    }
    const inside =
      rect.top >= clip.top - 1 &&
      rect.bottom <= clip.bottom + 1 &&
      rect.left >= clip.left - 1 &&
      rect.right <= clip.right + 1;
    if (!inside)
      return `clipped: match ${Math.round(rect.top)}..${Math.round(rect.bottom)} × ${Math.round(rect.left)}..${Math.round(rect.right)}, visible ${Math.round(clip.top)}..${Math.round(clip.bottom)} × ${Math.round(clip.left)}..${Math.round(clip.right)}`;
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (
      !top ||
      !range.startContainer.parentElement!.closest('[data-search-content]')!.contains(top)
    )
      return `covered by ${top?.className}`;
    return 'shown';
  });
const currentText = (page: Page) =>
  page.evaluate(() => [...(CSS.highlights.get('conversation-current') ?? [])].map(String));

test('every match is brought into sight and marked current: deep in scrolled outputs, folds, thoughts, plans and wide code', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '长输出查找');
  const plan = Array.from({ length: 80 }, (_, n) =>
    n === 75 ? `${n}. 合并 ${TERM} 分支` : `${n}. 第 ${n} 步`,
  ).join('\n');
  await seed(page, title, [
    ...Array.from({ length: 12 }, (_, i) => [
      user(`问题 ${i}`),
      ...[0, 1, 2].flatMap((k) =>
        tool(
          JSON.stringify({ command: `git log ${i}-${k}` }),
          longOutput(i * 10 + k, 40 + k * 120),
        ),
      ),
      reply(`回复 ${i}`),
    ]),
    [
      user('想一想'),
      thinking(
        Array.from({ length: 60 }, (_, n) =>
          n === 55 ? `第 ${n} 行：${TERM}` : `第 ${n} 行`,
        ).join('\n\n'),
      ),
      reply('想好了'),
    ],
    [
      user('写个计划'),
      // Said along the way, which folds the turn away, its plan to its heading.
      reply('先看看代码'),
      ...tool(
        JSON.stringify({ plan: `# 计划\n\n${plan}`, planFilePath: '/data/plans/p.md' }),
        'ok',
        'ExitPlanMode',
      ),
      reply('计划写好了'),
    ],
    [user('宽代码'), reply(`代码：\n\n\`\`\`\n${'x '.repeat(220)}${TERM}\n\`\`\``)],
  ]);
  await expect(page.getByText('计划写好了', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+f');
  await scopeTo(page, '搜索全部内容');
  await box(page).fill(TERM);
  await expect(count(page)).toHaveText(/ \/ 39$/);
  // Each, forwards from the first and then back a few: in sight, marked current, and the term.
  await box(page).press('Shift+Enter');
  while (!/^1 \//.test(await count(page).innerText())) await box(page).press('Enter');
  const failures: string[] = [];
  for (let n = 1; n <= 39 + 6; n++) {
    const index = n <= 39 ? n : 39 - (n - 39);
    await expect(count(page)).toHaveText(`${index} / 39`);
    const shown = await currentShown(page);
    if (shown !== 'shown') failures.push(`${index}: ${shown}`);
    expect(await currentText(page)).toEqual([TERM]);
    await box(page).press(n < 39 ? 'Enter' : 'Shift+Enter');
  }
  expect(failures).toEqual([]);
  // The folded plan opened and showed whole for its match.
  await expect(page.locator('.plan-body.whole')).toHaveCount(1);
  await expect(page.locator('.plan-more')).toHaveCount(0);
  await page.screenshot({ path: join(screenshots, 'conversation-find-deep.png') });
  // Closed, every fold is as it was.
  await box(page).press('Escape');
  await expect(page.locator('.turn-process[open]')).toHaveCount(0);
  await expect(page.locator('.plan-body')).toHaveCount(0);
});

test('only the conversation is searched by default; the scope, case, whole words and expressions change what is found', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '范围查找');
  await seed(page, title, [
    [
      user(`${TERM} 合进去了吗？调用API接口，测试中文内容`),
      thinking(`看看 ${TERM}`),
      ...tool(`git branch --list ${TERM}`, `* ${TERM}\n  main`),
      reply(`已经合入：Dev/Built-In-Browser 在 main 上。`),
    ],
  ]);
  await expect(page.getByText('已经合入', { exact: false })).toBeVisible();
  await page.keyboard.press('Control+f');
  await box(page).fill(TERM);
  // Your messages and Claude's replies; the steps stay folded and are not drawn.
  await expect(count(page)).toHaveText('1 / 2');
  await expect(page.locator('.tool[open], .turn-process[open], .work[open]')).toHaveCount(0);
  const scope = page.getByRole('button', { name: /^搜索范围/ });
  await expect(scope).not.toHaveClass(/changed/);
  await scope.click();
  const menu = page.getByRole('menu', { name: '搜索范围' });
  await expect(menu.getByRole('menuitemcheckbox', { name: '你的消息' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Claude 的回复' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(menu.getByRole('menuitemcheckbox', { name: '工具输出' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await page.screenshot({ path: join(screenshots, 'conversation-find-scope.png') });
  // Each kind added is counted, and the menu stays for the next.
  await menu.getByRole('menuitemcheckbox', { name: '工具输出' }).click();
  await expect(count(page)).toHaveText(/ \/ 3$/);
  await menu.getByRole('menuitemcheckbox', { name: '工具输入' }).click();
  await expect(count(page)).toHaveText(/ \/ 4$/);
  await menu.getByRole('menuitemcheckbox', { name: '思考' }).click();
  await expect(count(page)).toHaveText(/ \/ 5$/);
  // Only what is searched opens: the call holding the term, and the thought.
  await expect(page.locator('.tool:not(.thinking-block)[open]')).toHaveCount(1);
  await menu.getByRole('menuitemcheckbox', { name: '你的消息' }).click();
  await menu.getByRole('menuitemcheckbox', { name: 'Claude 的回复' }).click();
  await menu.getByRole('menuitemcheckbox', { name: '思考' }).click();
  await menu.getByRole('menuitemcheckbox', { name: '工具输入' }).click();
  await expect(count(page)).toHaveText('1 / 1');
  // The last kind left cannot be taken away.
  await expect(menu.getByRole('menuitemcheckbox', { name: '工具输出' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(scope).toHaveClass(/changed/);
  await scopeTo(page, '只搜对话正文');
  await expect(count(page)).toHaveText('1 / 2');
  await expect(scope).not.toHaveClass(/changed/);

  // Case, by button and by key.
  const matchCase = page.getByRole('button', { name: '区分大小写（Alt+C）' });
  await box(page).press('Alt+c');
  await expect(matchCase).toHaveAttribute('aria-pressed', 'true');
  await expect(count(page)).toHaveText('1 / 1');
  await matchCase.click();
  await expect(matchCase).toHaveAttribute('aria-pressed', 'false');
  await expect(count(page)).toHaveText('1 / 2');
  // Whole words: Latin has edges, Chinese characters are words of their own.
  const wholeWord = page.getByRole('button', { name: '全字匹配（Alt+W）' });
  await box(page).fill('PI');
  await expect(count(page)).toHaveText('1 / 1');
  await box(page).press('Alt+w');
  await expect(wholeWord).toHaveAttribute('aria-pressed', 'true');
  await expect(count(page)).toHaveText('0 / 0');
  await expect(count(page)).toHaveClass(/none/);
  await box(page).fill('API');
  await expect(count(page)).toHaveText('1 / 1');
  await box(page).fill('中文');
  await expect(count(page)).toHaveText('1 / 1');
  await box(page).press('Alt+w');
  await expect(wholeWord).toHaveAttribute('aria-pressed', 'false');
  // Expressions: a broken one says so in place, and typing goes on.
  const regexp = page.getByRole('button', { name: '使用正则表达式（Alt+R）' });
  await box(page).fill('dev/(built');
  await expect(count(page)).toHaveText('0 / 0');
  await box(page).press('Alt+r');
  await expect(regexp).toHaveAttribute('aria-pressed', 'true');
  await expect(count(page)).toHaveText('正则有误');
  await expect(page.locator('.find-box.invalid')).toBeVisible();
  await expect(box(page)).toHaveAttribute('aria-invalid', 'true');
  expect(await page.evaluate(() => CSS.highlights.has('conversation-matches'))).toBe(false);
  await page.screenshot({ path: join(screenshots, 'conversation-find-invalid.png') });
  await box(page).press('End');
  await box(page).pressSequentially('-in)-\\w+');
  await expect(page.locator('.find-box.invalid')).toHaveCount(0);
  await expect.poll(() => currentText(page)).toEqual([TERM]);
  await expect(count(page)).toHaveText('1 / 2');

  // Kept for the next find, in this session or another, while the program runs.
  await box(page).press('Escape');
  await expect(page.getByRole('search', { name: '对话内查找' })).toHaveCount(0);
  await createSession(page, '另一个');
  await page.keyboard.press('Control+f');
  await expect(regexp).toHaveAttribute('aria-pressed', 'true');
  await expect(matchCase).toHaveAttribute('aria-pressed', 'false');
});

// Pages of history before the one shown, with the term only in the first run and the last.
const pagedRuns = (word: string) =>
  // The page budget counts events, not turns. Keep three pages (2700 events) with streamed replies.
  Array.from({ length: 100 }, (_, i) => {
    const messageId = randomUUID();
    return [
      user(i === 0 || i === 99 ? `${word} 第 ${i} 轮` : `问题 ${i}`),
      ...Array.from(`回复 ${i} `.padEnd(25, '文'), (text) => ({
        type: 'text.delta',
        messageId,
        text,
      })),
    ];
  });
// Hold the first request on each page until the test has seen the searching state
// or pressed Escape. Subsequent pages need no artificial delay.
type HistoryGate = { requests: number; release?: () => void };
const holdHistory = (page: Page) =>
  page.addInitScript(() => {
    const gate = window as unknown as HistoryGate;
    gate.requests = 0;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (
        typeof data === 'string' &&
        data.includes('"session.history"') &&
        data.includes('"beforeSequence"') &&
        ++gate.requests === 1
      )
        gate.release = () => send.call(this, data);
      else send.call(this, data);
    };
  });
const pagesRequested = (page: Page) =>
  page.evaluate(() => (window as unknown as HistoryGate).requests);
const releaseHistory = (page: Page) =>
  page.evaluate(() => (window as unknown as HistoryGate).release!());

test('a reply that fails to render on an earlier page stays searchable without losing the draft', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '上翻历史');
  // An unpaired surrogate survives JSON but throws when the SVG preview builds its data URL.
  const source = '旧回复原文\n\n```svg\n<svg>\ud800</svg>\n```';
  // One full page of streamed events keeps the failing reply out of the initial view.
  const part = thinking('片段');
  await seed(page, title, [
    [user('很早的问题'), reply(source)],
    [
      user('最近的问题'),
      ...Array(1000).fill(part),
      reply('正文。\n\n'.repeat(50) + '**最近的回答**'),
    ],
  ]);
  const recent = page.locator('.message.assistant strong').filter({ hasText: '最近的回答' });
  const draft = page.getByRole('textbox', { name: '消息' });
  await expect(recent).toBeVisible();
  await expect(page.getByText('很早的问题')).toHaveCount(0);
  await draft.fill('还没发送');
  await page.locator('.conversation').evaluate((box) => (box.scrollTop = 0));
  await expect(page.getByText('很早的问题')).toBeVisible();
  await expect(page.locator('.message.assistant .message-content').first()).toContainText('```svg');
  await expect(page.locator('.session-row.selected')).toContainText(title);
  await expect(draft).toHaveValue('还没发送');
  await expect(recent).toBeVisible();
  await page.keyboard.press('Control+f');
  await box(page).fill('旧回复原文');
  await expect(count(page)).toHaveText('1 / 1');
  await expect.poll(() => currentShown(page)).toBe('shown');
});

test('looking back loads earlier pages until a match is found, shows it, and says when the whole session is searched', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await holdHistory(page);
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '往前找');
  await seed(page, title, pagedRuns('早期唯一词'));
  await expect(page.getByText(/^回复 99 /)).toBeVisible();
  await expect(page.getByRole('button', { name: '加载更早记录', exact: true })).toBeVisible();
  await page.keyboard.press('Control+f');
  await box(page).fill('早期唯一词');
  // Found in what is loaded, with more maybe before it.
  await expect(count(page)).toHaveText('1 / 1+');
  await expect(count(page)).toHaveAttribute('title', '已加载部分有 1 个；更早的记录还没搜');
  const earlier = page.getByRole('button', { name: '更早的记录' });
  await expect(earlier).toBeVisible();
  // Back from the first match: earlier pages come until one has a match, which becomes the current one.
  await page.getByRole('button', { name: '上一个匹配（Shift+Enter）' }).click();
  await expect(page.locator('.find-note')).toContainText('往前找');
  await page.screenshot({ path: join(screenshots, 'conversation-find-seeking.png') });
  await expect.poll(() => pagesRequested(page)).toBe(1);
  await releaseHistory(page);
  await expect(count(page)).toHaveText('1 / 2', { timeout: 20_000 });
  expect(await pagesRequested(page)).toBe(2);
  expect(await currentText(page)).toEqual(['早期唯一词']);
  await expect(page.getByText('早期唯一词 第 0 轮')).toBeVisible();
  expect(await currentShown(page)).toBe('shown');
  await expect(page.getByRole('button', { name: '加载更早记录', exact: true })).toHaveCount(0);
  await expect(earlier).toHaveCount(0);
  // The whole session is loaded now: back from the first goes round to the last.
  await box(page).press('Shift+Enter');
  await expect(count(page)).toHaveText('2 / 2');
  expect(await currentShown(page)).toBe('shown');

  // Nothing anywhere: looked for back to the start, stopped on the way, then to the start.
  const other = await createSession(page, '往前找不到');
  await seed(page, other, pagedRuns('另一个词'));
  await expect(page.getByText(/^回复 99 /)).toBeVisible();
  await page.keyboard.press('Control+f');
  await box(page).fill('不存在的词');
  await expect(count(page)).toHaveText('0 / 0');
  await expect(count(page)).not.toHaveClass(/none/);
  await box(page).press('Enter');
  await expect(page.locator('.find-note')).toContainText('往前找');
  // Esc stops looking, and leaves the find open.
  await expect.poll(() => pagesRequested(page)).toBe(1);
  await box(page).press('Escape');
  await expect(page.locator('.find-note')).toHaveCount(0);
  await expect(box(page)).toBeVisible();
  await releaseHistory(page);
  await expect(page.getByRole('button', { name: '加载更早记录', exact: true })).toBeEnabled();
  expect(await pagesRequested(page)).toBe(1);
  await page.getByRole('button', { name: '更早的记录' }).click();
  await expect(page.locator('.find-note')).toHaveText('已搜完整个会话', { timeout: 20_000 });
  expect(await pagesRequested(page)).toBe(2);
  await expect(count(page)).toHaveText('0 / 0');
  await expect(count(page)).toHaveClass(/none/);
  await expect(page.getByRole('button', { name: '更早的记录' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '上一个匹配（Shift+Enter）' })).toBeDisabled();
  await page.screenshot({ path: join(screenshots, 'conversation-find-reached.png') });
});

test('the find keeps its matches and the current one while a reply streams in', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto('/');
  await login(page);
  await createSession(page, '流式查找');
  await send(page, `先说一次 ${TERM}`);
  await settled(page);
  await page.keyboard.press('Control+f');
  await box(page).fill(TERM);
  await expect(count(page)).toHaveText('1 / 2');
  await box(page).press('Shift+Enter');
  await expect(count(page)).toHaveText('2 / 2');
  // A long reply comes in piece by piece, repeating the term.
  await send(page, `${TERM} `.repeat(12));
  await expect(page.getByRole('button', { name: '停止运行', exact: true })).toBeVisible();
  await box(page).focus();
  let last = 0;
  const seen: string[] = [];
  for (let n = 0; n < 40; n++) {
    await page.waitForTimeout(100);
    const [index, total] = (await count(page).innerText()).split(' / ').map(Number);
    // The current match stays the one chosen, and drawn; the count only grows.
    expect(index).toBe(2);
    expect(total).toBeGreaterThanOrEqual(last);
    last = total;
    const shown = await page.evaluate(() => {
      const [range] = [...(CSS.highlights.get('conversation-current') ?? [])] as Range[];
      return !!range && range.startContainer.isConnected && range.toString();
    });
    seen.push(String(shown));
    expect(shown).toBe('dev/built-in-browser');
  }
  await settled(page);
  await expect(count(page)).toHaveText('2 / 26');
  expect(last).toBeGreaterThan(2);
});

test('the find bar fits a narrow window', async ({ page }) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '窄屏查找');
  await seed(page, title, [[user(`${TERM} 合进去了吗？`), reply(`合进去了：${TERM}`)]]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press('Control+f');
  await box(page).fill(TERM);
  await expect(count(page)).toHaveText('1 / 2');
  const find = page.getByRole('search', { name: '对话内查找' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const name of ['区分大小写（Alt+C）', '下一个匹配（Enter）', '关闭查找（Esc）', '搜索范围'])
    await expect(find.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  const bar = await find.boundingBox();
  expect(bar!.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: join(screenshots, 'conversation-find-narrow.png') });
});

// A long session read back to its start: how long a search of all of it takes, as typed and as a reply streams.
test('searching a long session stays quick', async ({ page }) => {
  test.setTimeout(240_000);
  // Earlier pages asked of the service, counted.
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    const counted = window as unknown as { pages: number };
    counted.pages = 0;
    WebSocket.prototype.send = function (data) {
      if (typeof data === 'string' && data.includes('"beforeSequence"')) counted.pages++;
      send.call(this, data);
    };
  });
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '长会话查找');
  const prose = (i: number) =>
    `第 ${i} 轮的回复：**改动**在 \`src/app-${i}.ts\`，${'说明文字，'.repeat(60)}结束。`;
  const output = (i: number) =>
    Array.from({ length: 60 }, (_, n) => `${i}-${n} 0fc375a 版本号与变更记录 ok`).join('\n');
  await seed(
    page,
    title,
    Array.from({ length: 600 }, (_, i) => [
      user(`第 ${i} 个问题：${'背景，'.repeat(40)}`),
      thinking(`先想想第 ${i} 步。${'考虑，'.repeat(150)}`),
      ...tool(JSON.stringify({ command: `git log ${i}` }), output(i)),
      ...tool(JSON.stringify({ command: `git status ${i}` }), output(i + 1)),
      reply(prose(i)),
    ]),
  );
  await expect(page.getByText('第 599 轮的回复', { exact: false })).toBeVisible();
  await page.keyboard.press('Control+f');
  // Back to the start, for a word found nowhere: every page is loaded and searched.
  const started = Date.now();
  await box(page).fill('不存在的词');
  await box(page).press('Enter');
  await expect(page.locator('.find-note')).toHaveText('已搜完整个会话', { timeout: 200_000 });
  const back = Date.now() - started;
  const pages = await page.evaluate(() => (window as unknown as { pages: number }).pages);
  const size = await page.evaluate(() => ({
    messages: document.querySelectorAll('.message').length,
    text: [...document.querySelectorAll('[data-search-content]')].reduce(
      (sum, element) => sum + (element.textContent?.length ?? 0),
      0,
    ),
  }));
  // Each search is timed from the key to the matches drawn.
  await page.evaluate(() => {
    const times: number[] = [];
    (window as unknown as { times: number[] }).times = times;
    const set = CSS.highlights.set.bind(CSS.highlights);
    CSS.highlights.set = (name, value) => {
      if (name === 'conversation-matches') times.push(performance.now());
      return set(name, value);
    };
  });
  const timed = async (run: () => Promise<void>, done: () => Promise<void>) => {
    const from = await page.evaluate(() => performance.now());
    await run();
    await done();
    const painted = await page.evaluate(() =>
      (window as unknown as { times: number[] }).times.at(-1),
    );
    // A missing observation (or one from a previous search) must not count as zero.
    expect(painted).toBeGreaterThanOrEqual(from);
    return Math.round(painted! - from);
  };
  const conversation = await timed(
    () => box(page).fill('结束'),
    () => expect(count(page)).toHaveText(/ \/ 600$/),
  );
  // Keys typed into a search going on, after the first, which starts it and lays the whole conversation out.
  await box(page).fill('第');
  await expect(count(page)).toHaveText(/ \/ 1200$/);
  const typed = Date.now();
  await box(page).pressSequentially(' 300 轮');
  const perKey = (Date.now() - typed) / 6;
  await expect(count(page)).toHaveText('1 / 1');
  // The same keys in the message box, the find closed: what the window costs without it.
  await box(page).press('Escape');
  const message = page.getByRole('textbox', { name: '消息' });
  const plain = Date.now();
  await message.pressSequentially(' 300 轮');
  const perKeyClosed = (Date.now() - plain) / 6;
  await message.fill('');
  await page.keyboard.press('Control+f');
  // Every kind: the calls holding a match open, all 1,200 of them.
  await scopeTo(page, '搜索全部内容');
  const everything = await timed(
    () => box(page).fill('0fc375a 版本号'),
    () => expect(count(page)).toHaveText(/ \/ 5000\+$/, { timeout: 60_000 }),
  );
  // One piece of the conversation changes, as a streaming reply does: it alone is searched again.
  await scopeTo(page, '只搜对话正文');
  await box(page).fill('结束');
  await expect(count(page)).toHaveText(/ \/ 600$/);
  // Let the previous scope finish painting before timing the independent update.
  await page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  const streamed = await timed(
    () =>
      page.evaluate(() => {
        const last = [...document.querySelectorAll('[data-search-content="assistant"] p')].at(-1)!;
        last.append(' 结束');
      }),
    () => expect(count(page)).toHaveText(/ \/ 601$/),
  );
  console.log(
    `${size.messages} messages, ${Math.round(size.text / 1000)}k characters searched: back to the start through ${pages} earlier pages in ${back} ms; ` +
      `the conversation searched in ${conversation} ms, everything in ${everything} ms, one changed reply in ${streamed} ms; ` +
      `${perKey.toFixed(0)} ms per key (${perKeyClosed.toFixed(0)} ms in the message box)`,
  );
  // A slow message box must not make a slow find pass (or the other way around).
  expect(conversation).toBeLessThan(1000);
  expect(streamed).toBeLessThan(500);
  expect(perKeyClosed).toBeLessThan(150);
  expect(perKey).toBeLessThan(150);
});

test('the find bar’s “?” leads to its help, whose button opens the find again', async ({
  page,
}) => {
  await page.goto('/');
  await login(page);
  const title = await createSession(page, '查找帮助');
  await seed(page, title, [[user(`${TERM} 合进去了吗？`), reply(`合进去了：${TERM}`)]]);
  await page.keyboard.press('Control+f');
  await page.getByRole('button', { name: '对话内查找：说明', exact: true }).click();
  await expect(page.getByRole('heading', { name: '查找对话内容', exact: true })).toBeVisible();
  await expect(page.locator('.fig-find')).toBeVisible();
  await page.locator('.fig-find').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshots, 'conversation-find-help.png') });
  await page.getByRole('button', { name: '打开对话查找', exact: true }).click();
  await expect(box(page)).toBeFocused();
  await box(page).fill(TERM);
  await expect(count(page)).toHaveText('1 / 2');
});

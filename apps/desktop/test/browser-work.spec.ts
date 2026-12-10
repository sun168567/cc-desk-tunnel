import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '@playwright/test';
import { refIn, returned, startBrowser, startSite } from './browser-helpers.ts';
import type { Browser, Site } from './browser-helpers.ts';

// The built-in browser at work for Claude beyond one page: finding what is wrong with a page (its console, its
// requests), showing it as another device would see it, several tabs, a step handed to the user, a window the
// user has put away, and the tabs of the last run of the program.

test.describe.configure({ mode: 'serial' });
test.skip(process.platform !== 'win32', 'Windows desktop test');

let browser: Browser;
let site: Site;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  site = await startSite('Work');
  browser = await startBrowser('profile-browser-work');
  await browser.user('setSite', site.origin, 'allow');
});
test.afterAll(async () => {
  await browser?.close();
  await site?.close();
});

test('what is wrong with a page is said with the step that showed it, and found in its console and requests', async () => {
  // Loading: the requests that failed.
  const opened = await browser.claude('open', { url: `${site.origin}/debug` });
  expect(opened.text).toContain('- paragraph: Signed in as Guest');
  expect(opened.text).toMatch(
    /While loading, the page reported:\n(#\d+ GET \/(img\/avatar\.png|api\/profile) → 404 \([^)]*\)\n?){2}/,
  );
  // What the page warned of while loading is counted.
  expect(opened.text).toContain('Console: 1 warning (console tool).');
  // "Clicking Add does nothing": the error it throws, where, and the line of source.
  const add = await browser.run(`await click('text/Add');`);
  expect(add.text).toMatch(
    /While this ran, the page reported:\n\[uncaught error\] ReferenceError: state is not defined\n\s+at .*\/debug:\d+:\d+\)?\n\s+\d+ \| const payload = \{ tags: state\.tags\.split\(','\) \};/,
  );
  // A slow request and a failing one, by the browser's own clock; the error of Add again, counted.
  const stats = await browser.run(
    `await click('text/Add');
     await click('text/Stats');
     await wait(() => document.getElementById('out').textContent);
     const slow = requests({ filter: '/slow' })[0];
     const bad = requests({ failed: true }).find((entry) => entry.url.endsWith('/fail'));
     // The page read the failing answer, and never read the slow one: that one is not waited for.
     return { said: await text('#out'), slow, bad, body: await response(bad.id), unread: await response(slow.id) };`,
    { timeout: 12 },
  );
  expect(stats.error, stats.text).toBe(false);
  const out = returned(stats);
  expect(out.said).toBe('stats 200 500');
  expect(out.slow).toMatchObject({ method: 'GET', type: 'fetch', status: 200 });
  // Answered after more than a second, when in the page's load it went out; never ended, its body unread.
  expect(out.slow.wait).toBeGreaterThanOrEqual(1150);
  expect(out.slow.wait).toBeLessThan(10_000);
  expect(out.slow.unread).toBe(true);
  expect(out.slow.ms).toBeUndefined();
  expect(out.slow.start).toBeGreaterThan(0);
  expect(out.bad.ms).toBeLessThan(out.slow.wait);
  expect(out.body).toBe('{"error":"it broke"}');
  expect(out.unread).toBe(null);
  expect(stats.text).toMatch(/#\d+ GET \/fail → 500 \(fetch, at \d+ ms, \d+ ms, \d+ B\)/);
  // Said in full once in this load of the page; counted after.
  expect(stats.text).not.toContain('state is not defined');
  expect(stats.text).toMatch(/^Again [^\n]*: 1 error$/m);

  // The console tool: by level.
  const warnings = await browser.claude('console', { level: 'warning' });
  expect(warnings.text).toMatch(/\[warning\] deprecated: use v2 \(\/debug:\d+\)/);
  expect(warnings.text).toContain('[uncaught error] ReferenceError: state is not defined');
  expect((await browser.claude('console', { level: 'error' })).text).not.toContain('deprecated');
  // The network tool: the page's calls one by one, the marks of its load, the slowest, one in full.
  const list = await browser.claude('network');
  expect(list.text).toMatch(
    /^Network since the page loaded: \d+ requests, [\d.]+ k?B over the wire, 3 failed\. DOMContentLoaded at \d+ ms, load at \d+ ms\n#\d+ GET \/debug → 200 \(document, at 0 ms/,
  );
  const slowest = await browser.claude('network', { sort: 'time', top: 1 });
  expect(slowest.text).toMatch(
    /The 1 that took longest:\n#\d+ GET \/slow → 200 \(fetch, at \d+ ms, answered in \d+ ms, its body not read by the page\)/,
  );
  const failed = await browser.claude('network', { failed: true });
  expect(failed.text.match(/→ (404|500)/g)).toHaveLength(3);
  const id = /#(\d+) GET \/fail/.exec(failed.text)![1];
  const one = await browser.claude('network', { id: Number(id) });
  expect(one.text).toMatch(/Status: 500/);
  expect(one.text).toMatch(
    /Timing: sent \d+ ms into the page's load, waiting for the server \d+ ms/,
  );
  expect(one.text).toContain('Response body:\n{"error":"it broke"}');
  // Several at once.
  const two = await browser.claude('network', { id: `${id},1` });
  expect(two.text.match(/^#\d+ GET /gm)).toHaveLength(2);
  expect((await browser.claude('network', { id: 99999 })).text).toMatch(
    /There is no request #99999/,
  );

  // The page loaded again is a new load: what it says is said in full again.
  const again = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/debug`)}); return 'reloaded';`,
  );
  expect(again.text).toMatch(/#\d+ GET \/img\/avatar\.png → 404/);
  const all = await browser.claude('console', { all: true });
  // Each load apart, with which it is and when; and the line of source under an uncaught error here too.
  expect(
    all.text.match(/— load \d+ of .*\/debug, at \d\d:\d\d:\d\d —/g)!.length,
  ).toBeGreaterThanOrEqual(2);
  expect(all.text).toMatch(
    /\[uncaught error\] ReferenceError: state is not defined.*\n\s+at .*\n\s+\d+ \| const payload = \{ tags: state\.tags/,
  );
  // The lines around a place in the page's source, numbered, the place marked.
  const place = /\/debug:(\d+):\d+/.exec(all.text)![1];
  const around = await browser.run(`return await source('/debug:${place}', { context: 1 });`);
  // Three lines, and which of how many they are.
  expect(around.text.split('\n')).toHaveLength(4);
  expect(around.text).toMatch(/\n\(lines \d+–\d+ of \d+\)$/);
  expect(around.text).toMatch(
    new RegExp(`^> +${place} \\| +const payload = \\{ tags: state\\.tags`, 'm'),
  );
  expect(
    (
      await browser.run(
        `return await source('/never-loaded.js:3').catch((error) => error.message);`,
      )
    ).text,
  ).toMatch(/was not loaded by this page/);
  // A range of lines, the start of a file, a line that is not there; and what listens for a click.
  const more = returned(
    await browser.run(
      `return { range: await source('/debug:1-3'), whole: await source('/debug'), past: await source('/debug:9999'),
                add: await listeners('#add'), out: await listeners('#out') };`,
    ),
  );
  expect(more.range.split('\n')).toHaveLength(4);
  expect(more.range).toMatch(/^ +1 \| /);
  expect(more.range).not.toMatch(/^>/m);
  expect(more.range).toMatch(/\n\(lines 1–3 of \d+\)$/);
  // All of a short file: nothing is left to say about the rest.
  expect(more.whole).toMatch(/^ +1 \| <!doctype html>[\s\S]*<\/script><\/body><\/html>$/);
  expect(more.past).toMatch(/\/debug has \d+ lines: there is no line 9999\.\)$/);
  expect(more.add).toMatch(
    /^on the element itself, <button#add>:\n {2}click — line \d+: \(\) => \{ const payload = \{ tags: state\.tags/,
  );
  expect(more.out).toMatch(/^Nothing listens on this element, nor on anything it is in/);
});

test('what the page logs that is not words reads as what it is: with the step, in the console tool, in logs()', async () => {
  await browser.claude('open', { url: `${site.origin}/objects` });
  const clicked = await browser.run(`await click('#save');`);
  const object =
    'save failed: {"code":403,"msg":"denied","detail":{"field":"email","rules":["required"]}}';
  expect(clicked.text).toMatch(
    new RegExp(
      `While this ran, the page reported:\\n\\[error\\] ${object.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} \\(/objects:\\d+\\)`,
    ),
  );
  const said = (await browser.claude('console')).text;
  expect(said).toContain(`[error] ${object} (/objects:`);
  // An error, with where it was made; an element, as markup names it.
  expect(said).toMatch(
    /\[warning\] TypeError: quota is not a number \(\/objects:\d+\)\n {4}at HTMLButtonElement\.<anonymous> \(.*\/objects:\d+:\d+\)/,
  );
  expect(said).toMatch(/\[log\] <button#save\.primary> \(\/objects:\d+\)/);
  expect(said).not.toContain('[object Object]');
  const own = returned(await browser.run(`return logs().map((one) => one.text);`));
  expect(own).toEqual([object, 'TypeError: quota is not a number', '<button#save.primary>']);
  // Written as the console writes it; a value thrown, as its value.
  const refused = await browser.run(`await click('#refuse');`);
  expect(refused.text).toMatch(
    /\n\[uncaught error\] Uncaught \{"code":403,"reason":"denied"\}\n\s+at .*\(.*\/objects:\d+:\d+\)/,
  );
  const later = returned(await browser.run(`return logs().slice(3).map((one) => one.text);`));
  expect(later).toEqual(['Welcome to the shop', 'Uncaught {"code":403,"reason":"denied"}']);
});

test('what a page draws from a WebSocket is read from the socket: a terminal on a canvas', async () => {
  await browser.claude('open', { url: `${site.origin}/terminal` });
  const first = returned(
    await browser.run(
      `await wait(() => window.received >= 3);
       return { list: sockets(), text: received(), raw: received({ raw: true }), sent: sent(), page: await text() };`,
    ),
  );
  // Nothing of it is on the page as text.
  expect(first.page).not.toContain('Welcome');
  const address = `${site.origin.replace('http', 'ws')}/ws`;
  expect(first.list).toEqual([
    { id: expect.any(Number), url: address, state: 'open', received: 3, sent: 0 },
  ]);
  // As the terminal shows it: no colours, title or shell marks; the binary frame counted.
  expect(first.text).toBe('Welcome to Work\n$ \n(and 1 binary frame, 4 B, not shown)');
  expect(first.raw).toContain('\x1b[1;32mWork\x1b[0m');
  expect(first.sent).toBe(`Nothing sent. #${first.list[0].id} ${address} is open.`);
  // What one step brought: typing ls and Enter.
  const step = returned(
    await browser.run(
      `const at = mark();
       await click('#ls');
       await wait(() => window.received >= 6);
       return { got: received({ since: at }), typed: sent({ since: at }), other: received('nowhere') };`,
    ),
  );
  expect(step.got).toBe('ls\nfile-a  file-b\n$ ');
  expect(step.typed).toBe('ls\n');
  expect(step.other).toMatch(/^No socket of this page matches "nowhere"\. Its sockets: #\d+ ws:/);
  // The network tool says it is open, and how to read it.
  expect((await browser.claude('network')).text).toMatch(
    /\nOpen WebSockets: #\d+ ws:\/\/127\.0\.0\.1:\d+\/ws \(6 in, 3 out\)\. What they carry: received\(\) and sent\(\) in run; sockets\(\) lists them\.\n/,
  );
});

test('why an element looks as it does: its box, the rule that won each property, and what it won over', async () => {
  await browser.claude('open', { url: `${site.origin}/styles` });
  const out = returned(
    await browser.run(
      `const session = await page.createCDPSession();
       // Off unless someone turned it on: styles() leaves it as it found it.
       const off = () => session.send('CSS.getMatchedStylesForNode', { nodeId: 1 }).then(() => 'on', (error) => (/not enabled/i.test(error.message) ? 'off' : 'on'));
       const save = await styles('#save');
       const afterwards = await off();
       const note = await styles('#note', ['color', 'font-family', 'padding']);
       const plain = await styles('#plain');
       await session.send('DOM.enable'); await session.send('CSS.enable');
       const own = await styles('#note', 'color');
       const still = await off();
       await session.send('CSS.disable'); await session.send('DOM.disable');
       const row = await styles('#in-row', 'display');
       return { save, afterwards, note, plain, own, still, row, missing: await styles('#nothing').catch((error) => error.message) };`,
    ),
  );
  const save = out.save.split('\n');
  expect(save[0]).toBe('<button#save.primary.hidden> 0×0 at (0, 0), not displayed: display: none');
  expect(save).toContain(
    "display: none — .hidden { display: none !important }  app.css:6  (over .primary { display: inline-block }  app.css:1; the browser's default: button { display: inline-block })",
  );
  expect(save).toContain('border-radius: 3px — style="border-radius: 3px" (on the element itself)');
  expect(save).toContain('margin: 0px 4px — .primary { margin: 0 4px }  app.css:1');
  expect(save).toContain(
    "color: rgb(255, 255, 255) — .primary { color: #fff }  app.css:1  (over the browser's default: button { color: buttontext }; the browser's default: button { color: fieldtext })",
  );
  expect(out.afterwards).toBe('off');
  // A property asked by name: won by the more specific rule; inherited from what it is in; not set at all.
  const note = out.note.split('\n');
  expect(note[0]).toMatch(/^<p#note\.note> \d+×\d+ at \(\d+, \d+\), visible$/);
  expect(note[1]).toBe(
    'color: rgb(0, 128, 0) — #note { color: green }  app.css:8  (over .note { color: red }  app.css:7)',
  );
  expect(note[2]).toMatch(
    /^font-family: serif — inherited from <div\.card>: \.card \{ font-family: serif \} {2}the page's <style>, line \d+$/,
  );
  expect(note[3]).toBe('padding: 0px — set by no rule: its initial value');
  expect(out.plain).toMatch(
    /^<button#plain> \d+×\d+ at \(\d+, \d+\), visible\nNo rule of the page's sets anything on it: it has the browser's defaults for <button>/,
  );
  // Turned on by the code itself, it is left on.
  expect(out.own).toContain('color: rgb(0, 128, 0) — #note { color: green }');
  expect(out.still).toBe('on');
  expect(out.missing).toMatch(/Nothing on the page matches "#nothing"/);
  // A button in a row of a flex container is a block, whatever the browser's rule for buttons says: why is said.
  expect(out.row.split('\n')[1]).toBe(
    "display: block — the browser's default: button { display: inline-block } (block because it is an item of the flex container <div>)",
  );
});

test('where the time goes: a reload of the page, and steps of the code’s own; nothing is left running', async () => {
  await browser.claude('open', { url: `${site.origin}/perf` });
  const load = await browser.run(`return await perf();`, { timeout: 60 });
  expect(load.text).toMatch(
    /^A reload of http:\/\/127\.0\.0\.1:\d+\/perf, with what the browser has cached \(as a visitor coming back has it\):\n/,
  );
  expect(load.text).toMatch(
    /\nfirst byte from the server at [\d,]+ ms · first contentful paint [\d,]+ ms \(\w[\w ]*\) · largest contentful paint [\d,]+ ms \(\w[\w ]*\): <p#hero>\n/,
  );
  expect(load.text).toMatch(/\nDOMContentLoaded [\d,]+ ms · load [\d,]+ ms\n/);
  expect(load.text).toMatch(
    /\nLayout shift \(CLS\): 0\.\d{3} \(\w[\w ]*\), the largest 0\.\d{3} at [\d,]+ ms moving <\w+[^>]*>\.\n/,
  );
  expect(load.text).toMatch(/\nLong tasks: \d+, [\d,]+ ms in all, the longest 1\d\d ms at /);
  expect(load.text).toMatch(
    /\nRequests: \d+, [\d.]+ k?B over the wire( \(\d+ from the cache\))?: document 1 /,
  );
  const steps = returned(
    await browser.run(
      `const measured = await perf(async () => { await click('#crunch'); await wait(() => document.getElementById('sum').textContent); });
       const session = await page.createCDPSession();
       const running = () => session.send('Profiler.stop').then(() => 'a profile was running', (error) => error.message);
       const after = await running();
       const failed = await perf(async () => { throw new Error('a step failed'); }).catch((error) => error.message);
       return { measured, after, failed, afterFailing: await running(), wrong: await perf('click').catch((error) => error.message) };`,
      { timeout: 60 },
    ),
  );
  expect(steps.measured).toMatch(
    /^The steps took [\d,]+ ms\. The page's main thread: script [\d,]+ ms, style [\d,]+ ms, layout [\d,]+ ms \(busy [\d,]+ ms in all\)\.\nLong tasks: \d+, /,
  );
  // The handler's own function, by name and place, with most of the time.
  const crunch = /\n +([\d,]+) ms {2}crunchNumbers {2}\/perf:\d+\n/.exec(steps.measured);
  expect(crunch, steps.measured).toBeTruthy();
  expect(Number(crunch![1].replace(',', ''))).toBeGreaterThan(60);
  expect(Number(/script ([\d,]+) ms/.exec(steps.measured)![1].replace(',', ''))).toBeGreaterThan(
    100,
  );
  // Nothing left recording, also after steps that threw; and the error is the steps' own.
  expect(steps.after).not.toBe('a profile was running');
  expect(steps.failed).toBe('a step failed');
  expect(steps.afterFailing).not.toBe('a profile was running');
  expect(steps.wrong).toMatch(/^perf takes the steps to measure as a function/);
});

test('what was loaded and not used: of a reload, of steps; nothing is left measuring', async () => {
  await browser.claude('open', { url: `${site.origin}/coverage` });
  const out = returned(
    await browser.run(
      `const session = await page.createCDPSession();
       const measuring = async () => [
         await session.send('Profiler.takePreciseCoverage').then(() => 'js', (error) => error.message),
         await session.send('CSS.takeCoverageDelta').then(() => 'css', (error) => error.message),
       ];
       const load = await coverage();
       const steps = await coverage(async () => { await click('#open'); await wait(() => document.getElementById('panel').textContent); });
       const after = await measuring();
       const failed = await coverage(async () => { throw new Error('a step failed'); }).catch((error) => error.message);
       return { load, steps, after, failed, afterFailing: await measuring(), wrong: await coverage(5).catch((error) => error.message) };`,
      { timeout: 60 },
    ),
  );
  const load = out.load.split('\n');
  expect(load[0]).toMatch(
    /^Coverage of a reload of the page: JavaScript [\d.]+ k?B in [12] files?, [\d.]+ k?B of it \(\d+%\) not run; CSS [\d.]+ k?B in [12] files?, [\d.]+ k?B of it \(\d+%\) matching nothing\.$/,
  );
  expect(load[1]).toBe('The most unused:');
  // The largest unused first: the function nothing runs, the rules for elements that are not there.
  expect(load[2]).toMatch(/^ +[\d.]+ kB of [\d.]+ kB +\( 9\d%\) {2}JS {3}\/cover\.js$/);
  expect(load[3]).toMatch(/^ +[\d.]+ kB of [\d.]+ kB +\( 9\d%\) {2}CSS {2}\/cover\.css$/);
  expect(out.load).toContain('coverage(async () => { ...steps... }) measures steps of your own.');
  // Steps: what the click ran is used now.
  expect(out.steps).toMatch(/^Coverage of the steps: JavaScript /);
  expect(out.steps).not.toContain('measures steps of your own');
  for (const answer of [...out.after, ...out.afterFailing])
    expect(answer).toMatch(/not (been )?(started|enabled)/i);
  expect(out.failed).toBe('a step failed');
  expect(out.wrong).toMatch(/^coverage takes the steps to measure as a function/);
});

test('an answer of the server’s is put in its place by one line, stays from call to call, and is taken away', async () => {
  await browser.claude('open', { url: `${site.origin}/debug` });
  // JSON for one address, a failure for another by its method; the page is tried against them.
  const set = await browser.run(
    `const said = [await mock('/api/profile', { json: { name: 'Ada' } }), await mock('POST /order', { status: 503, body: 'busy' })];
     await page.reload();
     await wait(() => document.getElementById('who').textContent);
     return [...said, await text('#who')];`,
  );
  const out = returned(set);
  expect(out[0]).toBe(
    'Mocked: "/api/profile" → 200 JSON {"name":"Ada"}. It stays from call to call, reloads too, until mock() ends it; the requests it answers are marked "mocked" in network.',
  );
  expect(out[1]).toContain('"/api/profile" → 200 JSON {"name":"Ada"}; "POST /order" → 503 "busy"');
  expect(out[2]).toBe('Signed in as Ada');
  // Said while it is so: an answer that is not the server's must not be taken for it.
  expect(set.text).toContain(
    'Mocked in this tab, from call to call: "/api/profile" → 200 JSON {"name":"Ada"} (1 answered); "POST /order" → 503 "busy" (0 answered). When done: await mock().',
  );
  // In the list of requests too, the mock's answer is told from the server's.
  const listed = await browser.claude('network');
  expect(listed.text).toMatch(/GET \/api\/profile → 200 \([^)]*, mocked\)/);
  expect(listed.text).not.toMatch(/GET \/img\/avatar\.png → 404 \([^)]*mocked/);
  // The next call: still so; a GET of the same address as the POST is the server's own; late, or no answer.
  const next = await browser.run(
    `await page.reload();
     await wait(() => document.getElementById('who').textContent);
     const order = await page.evaluate(async () => { const got = await fetch('/order', { method: 'POST', body: '{}' }); return [got.status, await got.text()]; });
     const plain = await page.evaluate(async () => (await fetch('/order')).status);
     await mock(/\\/fail$/, { delay: 400 });
     const started = Date.now();
     const late = await page.evaluate(async () => (await fetch('/fail')).status);
     const took = Date.now() - started;
     await mock('/api/profile', { fail: true });
     const failed = await page.evaluate(() => fetch('/api/profile').then(() => 'answered', () => 'failed'));
     const fn = await mock('/echo-nothing', (request) => ({ json: { was: request.method() } }));
     const made = await page.evaluate(async () => (await (await fetch('/echo-nothing', { method: 'PUT' })).json()).was);
     const one = await mock('/api/profile', null);
     return { who: await text('#who'), order, plain, late, took, failed, made, one, none: await mock(), bad: await mock(5).catch((error) => error.message), noAnswer: await mock('/x').catch((error) => error.message) };`,
  );
  const then = returned(next);
  expect(then.who).toBe('Signed in as Ada');
  expect(then.order).toEqual([503, 'busy']);
  expect(then.plain).not.toBe(503);
  // Late, and otherwise the server's own answer.
  expect(then.late).toBe(500);
  expect(then.took).toBeGreaterThanOrEqual(380);
  expect(then.failed).toBe('failed');
  expect(then.made).toBe('PUT');
  expect(then.one).not.toContain('"/api/profile"');
  expect(then.one).toContain('"POST /order" → 503 "busy" (1 answered)');
  expect(then.none).toBe('Nothing is mocked: requests go to their servers.');
  expect(then.bad).toMatch(/mock takes part of an address/);
  expect(then.noAnswer).toMatch(/mock\("\/x"\) needs the answer to give/);
  expect(next.text).not.toContain('Mocked in this tab');
  // A mock of the same address again takes the place of the one before, and says so; what is mocked can be
  // asked without changing it; and what came after a place marked is given apart.
  const again = returned(
    await browser.run(
      `const first = await mock('/api/profile', 500);
       const second = await mock('/api/profile', { json: { name: 'Bo' } });
       const now = mocked();
       const at = mark();
       const got = await page.evaluate(async () => { const answer = await fetch('/api/profile'); return [answer.status, (await answer.json()).name]; });
       await page.evaluate(() => console.log('after the mark'));
       const since = requests({ since: at }).map((one) => [one.url.split('/').slice(3).join('/'), one.status, one.mocked === true]);
       const said = logs({ since: at }).map((one) => one.text);
       const all = requests().length;
       await mock();
       return { first, second, now, got, since, said, all, none: mocked() };`,
    ),
  );
  expect(again.first).toMatch(/^Mocked: "\/api\/profile" → 500\. It stays from call to call/);
  expect(again.second).toMatch(
    /^Mocked \(in place of the mock of the same address before\): "\/api\/profile" → 200 JSON \{"name":"Bo"\}\. It stays/,
  );
  expect(again.now).toBe('Mocked: "/api/profile" → 200 JSON {"name":"Bo"} (0 answered).');
  expect(again.got).toEqual([200, 'Bo']);
  expect(again.since).toEqual([['api/profile', 200, true]]);
  expect(again.said).toEqual(['after the mark']);
  expect(again.all).toBeGreaterThan(1);
  expect(again.none).toBe('Nothing is mocked.');
  // Taken away: the server answers again, and nothing of the page's waits on a handler.
  const after = await browser.run(
    `await page.reload(); await wait(() => document.getElementById('who').textContent); return await text('#who');`,
  );
  expect(after.text).toContain('Signed in as Guest');
  expect(after.text).not.toMatch(/Mocked in this tab|interception is still on/);
});

test('the debugging protocol and request interception are the code’s to use on the page it is on', async () => {
  await browser.claude('open', { url: `${site.origin}/debug` });
  const result = await browser.run(
    `// An answer of the server's put in its place: what the page does with it.
     await page.setRequestInterception(true);
     const handler = (request) =>
       request.url().endsWith('/api/profile')
         ? request.respond({ status: 200, contentType: 'application/json', body: '{"name":"Sam"}' })
         : request.continue();
     page.on('request', handler);
     await goto(page.url());
     const who = await text('#who');
     page.off('request', handler);
     await page.setRequestInterception(false);
     // The protocol itself: which rule colours the heading, what listens to the button.
     const session = await page.createCDPSession();
     await session.send('DOM.enable');
     await session.send('CSS.enable');
     const { root } = await session.send('DOM.getDocument');
     const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#add' });
     const { computedStyle } = await session.send('CSS.getComputedStyleForNode', { nodeId });
     const { object } = await session.send('DOM.resolveNode', { nodeId });
     const { listeners } = await session.send('DOMDebugger.getEventListeners', { objectId: object.objectId });
     const metrics = await session.send('Performance.getMetrics');
     await session.detach();
     return {
       who,
       display: computedStyle.find((entry) => entry.name === 'display').value,
       listens: listeners.map((entry) => entry.type),
       metrics: metrics.metrics.length > 0,
       // The page's own session goes on after one of the code's is let go.
       still: await page.title(),
     };`,
  );
  expect(returned(result)).toEqual({
    who: 'Signed in as Sam',
    display: 'inline-block',
    listens: ['click'],
    metrics: true,
    still: 'Site Work',
  });
  expect(result.text).not.toContain('interception');
  // Left on at the end of a call, every later request of the page waits for the code: said, until it is off.
  const left = await browser.run(
    `await page.setRequestInterception(true); state.pass = (request) => request.continue(); page.on('request', state.pass); return 'on';`,
  );
  expect(left.text).toMatch(
    /^on\n\nRequest interception is still on in this tab: .*await page\.setRequestInterception\(false\)\./,
  );
  const off = await browser.run(
    `page.off('request', state.pass); await page.setRequestInterception(false); return 'off';`,
  );
  expect(off.text).toBe('off');
  // Some of the requests: of how many.
  expect((await browser.claude('network', { failed: true })).text).toMatch(
    /^Network since the page loaded: \d+ of \d+ requests \(those that failed\)/,
  );
});

test('a page shown as another device, another colour scheme, another place would see it; and put back', async () => {
  await browser.claude('open', { url: `${site.origin}/media` });
  const before = returned(
    await browser.run(
      `return [await text('#width'), await text('#scheme'), await page.evaluate(() => navigator.userAgent)];`,
    ),
  );
  const shown = await browser.run(
    `await emulate({ width: 400, height: 700, colorScheme: 'dark', userAgent: 'Phone/1.0', timezone: 'Asia/Tokyo', locale: 'fr-FR' });
     return {
       width: await text('#width'),
       scheme: await text('#scheme'),
       narrow: await page.evaluate(() => getComputedStyle(document.getElementById('narrow')).display),
       agent: await page.evaluate(() => navigator.userAgent),
       zone: await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
       language: await page.evaluate(() => navigator.language),
     };`,
  );
  expect(returned(shown)).toEqual({
    width: 'width 400',
    scheme: 'dark',
    narrow: 'block',
    agent: 'Phone/1.0',
    zone: 'Asia/Tokyo',
    language: 'fr-FR',
  });
  expect(returned(shown).agent).not.toBe(before[2]);
  // It stays, and is said where the tabs are listed; a picture is of the page at that size.
  expect((await browser.claude('tabs')).text).toMatch(/emulating .*400×700/);
  // A device by name: its screen, its touch and what it tells sites it is, together. A name or a setting
  // that there is not is said, not passed over.
  const device = returned(
    await browser.run(
      `const said = await emulate({ device: 'iPhone 15' });
       const seen = [said, await page.evaluate(() => screen.width), await page.evaluate(() => navigator.userAgent), await page.evaluate(() => navigator.maxTouchPoints > 0)];
       const none = await emulate({ device: 'Nokia 3310' }).catch((error) => error.message);
       const wrong = await emulate({ colour: 'dark' }).catch((error) => error.message);
       await emulate({ width: 400, height: 700, mobile: false, touch: false, scale: 0, userAgent: 'Phone/1.0' });
       return [...seen, none, wrong];`,
    ),
  );
  expect(device[0]).toMatch(/^Emulating: iPhone 15, 393×659 mobile @3x/);
  // The screen is the phone's; a page that sets no viewport is laid out wider on it, as on a phone.
  expect(device[1]).toBe(393);
  expect(device[2]).toContain('iPhone');
  expect(device[3]).toBe(true);
  expect(device[4]).toMatch(/no device called "Nokia 3310"\. Some that there are: "iPhone 15"/);
  expect(device[5]).toMatch(/emulate does not know "colour"\. It takes: device, width, height/);
  // As dense as the screen is, unless a density is asked for: then that, and said.
  const dense = returned(
    await browser.run(
      `const own = await page.evaluate(() => devicePixelRatio);
       await emulate({ scale: 3 });
       const asked = await page.evaluate(() => Math.round(devicePixelRatio * 100) / 100);
       const said = await emulate({ scale: 0 });
       return [own === await page.evaluate(() => devicePixelRatio), asked, /@/.test(said)];`,
    ),
  );
  expect(dense).toEqual([true, 3, false]);
  const picture = await browser.claude('screenshot');
  expect(picture.pictures).toBe(1);
  expect(picture.text).toMatch(/400×700/);
  // Without a network: the page's requests fail, and that is said.
  const offline = await browser.run(
    `await emulate({ network: 'offline' });
     const failed = await page.evaluate(() => fetch('/whoami').then(() => 'answered', (error) => error.message));
     await emulate({ network: null });
     const back = await page.evaluate(() => fetch('/whoami').then((r) => r.status));
     return { failed, back };`,
  );
  expect(returned(offline)).toEqual({ failed: 'Failed to fetch', back: 200 });
  expect((await browser.run(`await emulate({ network: 'Dial-up' });`)).text).toMatch(
    /emulate: network is one of "offline", "Slow 3G"/,
  );
  // Put back.
  const after = returned(
    await browser.run(
      `await emulate(null); return [await text('#width'), await text('#scheme'), await page.evaluate(() => navigator.userAgent)];`,
    ),
  );
  expect(after).toEqual(before);
  // Asked without anything to set, it says what is emulated and changes nothing.
  const asked = returned(
    await browser.run(
      `const none = await emulate(); await emulate({ colorScheme: 'dark' }); const some = await emulate(); const still = await text('#scheme'); await emulate(null); return { none, some, still, back: await emulate() };`,
    ),
  );
  expect(asked.none).toBe('Nothing is emulated.');
  expect(asked.some).toMatch(/^Emulating: .*dark/);
  expect(asked.still).toBe(before[1] === 'dark' ? before[1] : 'dark');
  expect(asked.back).toBe('Nothing is emulated.');
  expect((await browser.claude('tabs')).text).not.toContain('emulating');
});

test('several tabs: one a page opens, one the code opens, each worked with the same helpers', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/` });
  const mine = /^Tab (\S+)/.exec(opened.text)![1];
  // A link that opens a new tab: the tab is worked in the same call, without knowing its name.
  const sameCall = await browser.run(
    `await click('#pop'); const there = await tab(); const read = [there.id !== id, await there.text('h1')]; await closeTab(there.id); return read;`,
  );
  expect(returned(sameCall)).toEqual([true, 'Next page of Work']);
  expect(
    (await browser.run(`return await tab().then(() => 'a tab', (error) => error.message);`)).text,
  ).toMatch(/tab\(\) without a name is the tab this page opened last, and it has opened none/);
  // Said, with the tab's name, to a call that did not take it up.
  const popped = await browser.run(`await click('#pop'); await sleep(600); return 'clicked';`);
  const other = /opened a new tab[^.]*?\b(t\d+)\b/i.exec(popped.text)?.[1];
  expect(other, popped.text).toBeTruthy();
  // The helpers on another tab, in the same call; and a tab opened from code.
  const both = await browser.run(
    `const there = await tab(${JSON.stringify(other)});
     const fresh = await openTab(${JSON.stringify(`${site.origin}/form`)});
     await fresh.fill('aria/Customer name', 'Grace');
     const out = {
       here: await text('h1'),
       there: await there.text('h1'),
       fresh: await fresh.page.$eval('[name=customer]', (el) => el.value),
       found: (await there.find('next page')).split('\\n')[0],
       ids: [id, there.id, fresh.id],
     };
     out.left = await closeTab(fresh.id);
     return out;`,
  );
  const out = returned(both);
  expect(out.here).toBe('Home of Work');
  expect(out.there).toBe('Next page of Work');
  expect(out.fresh).toBe('Grace');
  expect(out.found).toMatch(/^1 line with "next page"/);
  expect(out.ids[0]).toBe(mine);
  expect(out.ids[1]).toBe(other);
  expect(out.left).not.toContain(out.ids[2]);
  // The list: which is Claude's default, which the user is looking at.
  const list = await browser.claude('tabs');
  expect(list.text).toMatch(new RegExp(`^${mine} \\[default[^\\]]*\\]: Site Work — `, 'm'));
  expect(list.text).toMatch(new RegExp(`^${other}[^\\n]*: Site Work — .*/next$`, 'm'));
  // How to reach another tab from code, by the name of one that is there.
  const named = /In run, tab\("(t\d+)"\) gives the helpers on another tab\.$/.exec(list.text)?.[1];
  expect(named, list.text).toBeTruthy();
  expect(named).not.toBe(mine);
  expect(list.text).toMatch(new RegExp(`^${named}\\b`, 'm'));
  // Another made the default; then closed, and the default is said still.
  expect((await browser.claude('tabs', { select: other })).text).toMatch(
    new RegExp(`^${other} \\[default`, 'm'),
  );
  expect((await browser.claude('snapshot')).text).toContain('Next page of Work');
  const closed = await browser.claude('tabs', { close: other });
  expect(closed.text).not.toMatch(new RegExp(`^${other}\\b`, 'm'));
  expect(closed.text).toMatch(/\[default/);
  expect((await browser.claude('tabs', { close: 't999' })).text).toMatch(/There is no tab t999/);
  // One tab left: no other to name.
  let left = closed.text;
  for (const id of left.match(/^t\d+(?=[ :])/gm) ?? [])
    if (!new RegExp(`^${id} \\[default`, 'm').test(left))
      left = (await browser.claude('tabs', { close: id })).text;
  expect(left.match(/^t\d+/gm)).toHaveLength(1);
  expect(left).not.toContain('tab(');
  expect(left).not.toContain('default: where');
  // Tabs are the browser's to open and close, not the page object's: said with the way that works.
  const wrong = await browser.run(
    `const out = {};
     out.open = await page.browser().newPage().then(() => 'opened', (error) => error.message);
     out.close = await page.close().then(() => 'closed', (error) => error.message);
     out.own = await closeTab(id).then(() => 'closed', (error) => error.message);
     return out;`,
  );
  const said = returned(wrong);
  expect(said.open).toContain('A tab is opened with openTab(url) in run');
  expect(said.close).toContain('A tab is closed with closeTab("t2") in run');
  expect(said.own).toContain('that is the tab this code runs on');
});

test('the user’s page is not replaced by an address Claude opens: it opens beside it, unless the call names the tab', async () => {
  const tabOf = async (id: string) =>
    (await browser.state()).tabs.find((tab: any) => tab.id === id);
  const startOver = async () => {
    for (const tab of (await browser.state()).tabs) await browser.user('close', tab.id);
    await expect.poll(async () => (await browser.state()).tabs.length).toBe(0);
  };
  await startOver();
  // The user's page, in view; Claude has no tab yet.
  const theirs = await browser.user<string>('open', `${site.origin}/?theirs`);
  await expect.poll(async () => (await tabOf(theirs))?.title).toBe('Site Work');
  const opened = await browser.claude('open', { url: `${site.origin}/next` });
  const mine = /^Tab (\S+)/.exec(opened.text)![1]!;
  expect(mine).not.toBe(theirs);
  expect(opened.text.split('\n')[0]).toBe(
    `Tab ${mine} (new; the user's tab ${theirs} was left as it is)`,
  );
  expect(opened.text).toContain('Next page of Work');
  // Their page is where it was, still in view; the new tab is Claude's, and where its calls go from now on.
  expect((await tabOf(theirs)).url).toBe(`${site.origin}/?theirs`);
  expect((await browser.state()).active).toBe(theirs);
  expect((await tabOf(mine)).claude).toBe(true);
  expect((await browser.claude('snapshot')).text).toContain(`URL: ${site.origin}/next`);
  // Opened again: Claude's own tab goes there, and no other tab is made.
  const again = await browser.claude('open', { url: `${site.origin}/form` });
  expect(again.text.split('\n')[0]).toBe(`Tab ${mine}`);
  expect((await browser.state()).tabs).toHaveLength(2);
  expect((await browser.claude('tabs')).text).toMatch(
    new RegExp(`^${mine} \\[default, yours\\]`, 'm'),
  );
  // A tab named is navigated, whoever opened it.
  const named = await browser.claude('open', { url: `${site.origin}/widgets`, tab: theirs });
  expect(named.text.split('\n')[0]).toBe(`Tab ${theirs}`);
  expect((await tabOf(theirs)).url).toBe(`${site.origin}/widgets`);
  // goto in code: on the user's tab only where the call names it. Not named, nothing leaves the page, by the
  // helper or by Puppeteer's own.
  for (const code of [
    `await goto(${JSON.stringify(`${site.origin}/next`)});`,
    `await page.goto(${JSON.stringify(`${site.origin}/next`)});`,
  ]) {
    const refused = await browser.run(code);
    expect(refused.error, code).toBe(true);
    expect(refused.text, code).toContain(
      `tab ${theirs} is the user's, and its page is not replaced unless the call names the tab (tab: "${theirs}"). For another address use open`,
    );
    expect((await tabOf(theirs)).url).toBe(`${site.origin}/widgets`);
  }
  // Acting on what is there is not leaving it: a click on a link goes where it leads.
  expect(
    (await browser.run(`await click('#all-link'); return page.url();`)).text.split('\n')[0],
  ).toBe(`${site.origin}/widgets#all`);
  const went = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/next`)}); return page.url();`,
    { tab: theirs },
  );
  expect(went.text.split('\n')[0]).toBe(`${site.origin}/next`);
  // And in Claude's own tab, goto goes without a name.
  const own = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/`)}); return page.url();`,
    { tab: mine },
  );
  expect(own.text.split('\n')[0]).toBe(`${site.origin}/`);
  expect(
    (await browser.run(`await goto(${JSON.stringify(`${site.origin}/next`)}); return page.url();`))
      .text,
  ).toMatch(new RegExp(`^${site.origin}/next`));

  // The page in view read before anything is opened: read where it is, and left as it is by the next open.
  await startOver();
  const looked = await browser.user<string>('open', `${site.origin}/?looked`);
  await expect.poll(async () => (await tabOf(looked))?.title).toBe('Site Work');
  const read = await browser.claude('snapshot');
  expect(read.text).toContain(`URL: ${site.origin}/?looked`);
  expect((await browser.claude('find', { text: 'Secret of Work' })).text).toContain(
    'Work-page-secret',
  );
  const beside = await browser.claude('open', { url: `${site.origin}/next` });
  const other = /^Tab (\S+)/.exec(beside.text)![1]!;
  expect(other).not.toBe(looked);
  expect((await tabOf(looked)).url).toBe(`${site.origin}/?looked`);
  // An empty tab of the user's has no page to lose: it is the one Claude goes somewhere in.
  await startOver();
  const empty = await browser.user<string>('open', '');
  const into = await browser.claude('open', { url: `${site.origin}/next` });
  expect(into.text.split('\n')[0]).toBe(`Tab ${empty}`);
  expect((await browser.state()).tabs).toHaveLength(1);
});

test('each conversation’s Claude has its own tabs: where its calls go unless they name another', async () => {
  const tabOf = async (id: string) =>
    (await browser.state()).tabs.find((tab: any) => tab.id === id);
  for (const tab of (await browser.state()).tabs) await browser.user('close', tab.id);
  await expect.poll(async () => (await browser.state()).tabs.length).toBe(0);
  const theirs = await browser.user<string>('open', `${site.origin}/?theirs`);
  await expect.poll(async () => (await tabOf(theirs))?.title).toBe('Site Work');
  const as = (session: string, tool: string, args: Record<string, unknown> = {}) =>
    browser.claude(tool, args, session);
  const tabIn = (result: { text: string }) => /^Tab (\S+)/.exec(result.text)![1]!;

  const a = tabIn(await as('A', 'open', { url: `${site.origin}/next` }));
  // B has used no tab yet, and the one in view is A's: B's address opens beside it.
  await browser.user('select', a);
  const opened = await as('B', 'open', { url: `${site.origin}/form` });
  const b = tabIn(opened);
  expect(b).not.toBe(a);
  expect(opened.text.split('\n')[0]).toBe(
    `Tab ${b} (new; another session's tab ${a} was left as it is)`,
  );
  // Whoever worked last, each goes on in its own tab.
  expect((await as('A', 'snapshot')).text).toContain(`URL: ${site.origin}/next`);
  expect((await as('B', 'snapshot')).text).toContain(`URL: ${site.origin}/form`);
  expect((await as('B', 'open', { url: `${site.origin}/widgets` })).text.split('\n')[0]).toBe(
    `Tab ${b}`,
  );
  expect((await tabOf(a)).url).toBe(`${site.origin}/next`);
  expect((await as('A', 'find', { text: 'Next page' })).text).toContain('Next page of Work');
  // The list is every tab, each said to be the asker's or another session's; the user's are neither.
  const listed = await as('B', 'tabs');
  expect(listed.text).toMatch(new RegExp(`^${b} \\[default, yours\\]`, 'm'));
  expect(listed.text).toMatch(new RegExp(`^${a} \\[another session's\\b`, 'm'));
  expect(listed.text).toMatch(new RegExp(`^${theirs}: `, 'm'));
  const theirList = await as('A', 'tabs');
  expect(theirList.text).toMatch(new RegExp(`^${a} \\[default, yours\\b`, 'm'));
  expect(theirList.text).toMatch(new RegExp(`^${b} \\[another session's\\]`, 'm'));
  // Named, A's tab is B's to work on, and to send elsewhere; it stays A's.
  expect(
    (await as('B', 'run', { code: `return await text('h1');`, tab: a })).text.split('\n')[0],
  ).toBe('Next page of Work');
  expect(
    (await as('B', 'open', { url: `${site.origin}/?moved`, tab: a })).text.split('\n')[0],
  ).toBe(`Tab ${a}`);
  expect((await tabOf(a)).url).toBe(`${site.origin}/?moved`);
  expect((await as('A', 'tabs')).text).toMatch(new RegExp(`^${a} \\[default, yours\\b`, 'm'));
  // B's default is now A's tab, whose page B's code does not replace without naming it.
  const refused = await as('B', 'run', {
    code: `await goto(${JSON.stringify(`${site.origin}/next`)});`,
  });
  expect(refused.text).toContain(`tab ${a} is another session's, and its page is not replaced`);
  // Calls with no session are one scope of their own, as every call was before: with no tab used yet, its
  // default is the tab in view.
  const plain = await browser.claude('tabs');
  expect(plain.text).toMatch(new RegExp(`^${a} \\[default, another session's\\b`, 'm'));
  expect(plain.text).toMatch(new RegExp(`^${b} \\[another session's\\]`, 'm'));
});

test('a window a page opens is a tab still in touch with it: a sign-in window, a window written into, a form sent to a new tab', async () => {
  const newTab = (result: { text: string }) => {
    const id = /opened a new tab[^.]*?\b(t\d+)\b/i.exec(result.text)?.[1];
    expect(id, result.text).toBeTruthy();
    return id!;
  };
  const open = async (id: string) => (await browser.state()).tabs.some((tab: any) => tab.id === id);
  await browser.claude('open', { url: `${site.origin}/signin` });
  // The sign-in window knows what opened it, tells it who signed in, and closes itself: its tab goes with it.
  const signin = newTab(
    await browser.run(`await click('#with'); await sleep(800); return 'clicked';`),
  );
  const signed = await browser.run(
    `const there = await tab(${JSON.stringify(signin)});
     const from = await there.text('#from');
     await there.click('#approve');
     await wait(() => document.getElementById('who').textContent.startsWith('Signed in'));
     return { from, who: await text('#who') };`,
  );
  // The step that closed the window is not a failure: it is said, and the code goes on.
  const [said, value] = signed.text.split('\n').filter(Boolean);
  expect(said).toBe(`click: tab ${signin} closed with this step (its page closed itself).`);
  expect(JSON.parse(value)).toEqual({ from: 'opened by /signin', who: 'Signed in as ada' });
  await expect.poll(() => open(signin)).toBe(false);
  expect((await browser.claude('tabs')).text).not.toMatch(new RegExp(`^${signin}\\b`, 'm'));
  // A window opened empty, for the page to write into.
  const written = await browser.run(
    `await click('#receipt'); await sleep(600); return await text('#who');`,
  );
  expect(written.text).toMatch(/^receipt written/);
  const receipt = newTab(written);
  const read = await browser.run(
    `const there = await tab(${JSON.stringify(receipt)}); return await there.text('h1');`,
  );
  expect(read.text).toMatch(/^Receipt 42/);
  await browser.claude('tabs', { close: receipt });
  // A form sent to a new tab arrives there with what was filled in, and where it came from.
  const posted = newTab(
    await browser.run(`await click('#post'); await sleep(800); return 'sent';`),
  );
  const echo = await browser.run(
    `const there = await tab(${JSON.stringify(posted)}); return await there.text('#got');`,
  );
  expect(echo.text).toMatch(/^POST q=sent\+along from \/signin/);
  // Closing the tab it came from leaves it open.
  const mine = (await browser.state()).tabs.find((tab: any) => tab.url.endsWith('/signin')).id;
  const fresh = await browser.user<string>('open', `${site.origin}/next`);
  await browser.user('close', mine);
  await new Promise((done) => setTimeout(done, 500));
  expect(await open(posted)).toBe(true);
  await browser.user('close', posted);
  // Other kinds of address are not opened, and that is said.
  const refused = await browser.run(
    `const got = await page.evaluate(() => String(window.open('data:text/html,<h1>made up</h1>')));
     await sleep(300);
     return got;`,
    { tab: fresh },
  );
  expect(refused.text).toMatch(/^null/);
  expect(refused.text).toContain('tried to open a window at a data: address');
});

test('a step that is the user’s is handed to them, and Claude goes on when they say so', async () => {
  await browser.claude('open', { url: `${site.origin}/form` });
  const pending = browser.claude('handoff', { request: 'Please fill in your name' });
  await expect
    .poll(async () => (await browser.state()).agent.handoff?.text)
    .toBe('Please fill in your name');
  // The user has the browser meanwhile.
  expect((await browser.state()).agent.takeover).toBe(true);
  await browser.inTab(
    site.origin,
    `document.querySelector('[name=customer]').value = 'typed by the user'`,
  );
  await browser.user('handoff', (await browser.state()).agent.handoff.id, 'done');
  const done = await pending;
  expect(done.text).toMatch(/^The user says it is done\.\n\nPage: Site Work/);
  expect(done.text).toContain('- textbox "Customer name"');
  expect((await browser.state()).agent.takeover).toBe(false);
  expect((await browser.run(`return await text('[name=customer]');`)).text).toBe(
    'typed by the user',
  );
  // Declined.
  const second = browser.claude('handoff', { request: 'Pay, please' });
  await expect.poll(async () => (await browser.state()).agent.handoff?.text).toBe('Pay, please');
  await browser.user('handoff', (await browser.state()).agent.handoff.id, 'cancel');
  expect((await second).text).toBe('The user declined to do this. Ask them how to go on.');
  expect((await browser.claude('handoff', { request: '  ' })).text).toMatch(
    /handoff needs a short request/,
  );
});

test('a page that asks to confirm leaving: left at Claude’s step and said so, asked of the user at theirs', async () => {
  // The question the user would be asked, answered here (0: leave, 1: stay), and counted.
  const answer = (choice: number) =>
    browser.application.evaluate(({ dialog }, chosen) => {
      const kept = globalThis as unknown as { leaveAsked: number };
      kept.leaveAsked = 0;
      dialog.showMessageBoxSync = (() => {
        kept.leaveAsked += 1;
        return chosen;
      }) as unknown as typeof dialog.showMessageBoxSync;
    }, choice);
  const asked = () =>
    browser.application.evaluate(
      () => (globalThis as unknown as { leaveAsked: number }).leaveAsked,
    );
  const said =
    'The page asked to confirm leaving it (it may have held changes not saved), and was left.';
  const draft = `${site.origin}/unsaved`;
  await answer(1);
  // Claude's goto, its open, and a reload in its code leave the page; the user is not asked.
  await browser.claude('open', { url: draft });
  const left = await browser.run(
    `await click('#draft'); await type('words'); await goto(${JSON.stringify(`${site.origin}/next`)}); return page.url();`,
  );
  expect(left.text.split('\n\n')[0]).toBe(`${site.origin}/next`);
  expect(left.text).toContain(`Note: ${said}`);
  await browser.run(
    `await goto(${JSON.stringify(draft)}); await click('#draft'); await type('x');`,
  );
  const opened = await browser.claude('open', { url: `${site.origin}/next` });
  expect(opened.text).toContain('Next page of Work');
  expect(opened.text).toContain(`Note: ${said}`);
  await browser.run(
    `await goto(${JSON.stringify(draft)}); await click('#draft'); await type('x');`,
  );
  const reloaded = await browser.run(`await page.reload(); return 'reloaded';`);
  expect(reloaded.error, reloaded.text).toBe(false);
  expect(reloaded.text).toContain(`Note: ${said}`);
  expect(await asked()).toBe(0);
  // A page that has not been typed into asks nothing, and nothing is said.
  const plain = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/next`)}); return page.url();`,
  );
  expect(plain.text).not.toContain('confirm leaving');
  // The user's own steps: they are asked. Staying keeps the page, and what was typed in it.
  await browser.run(
    `await goto(${JSON.stringify(draft)}); await click('#draft'); await type('kept');`,
  );
  const id = (await browser.state()).agent.tab;
  const tabOf = async () => (await browser.state()).tabs.find((tab: any) => tab.id === id);
  await browser.user('navigate', id, `${site.origin}/next`);
  await expect.poll(asked).toBe(1);
  await browser.user('reload', id);
  await expect.poll(asked).toBe(2);
  await new Promise((done) => setTimeout(done, 500));
  expect((await tabOf()).url).toBe(draft);
  expect(await browser.inTab(draft, `document.getElementById('draft').value`)).toBe('kept');
  // Leaving.
  await answer(0);
  await browser.user('navigate', id, `${site.origin}/next`);
  await expect.poll(async () => (await tabOf()).url).toBe(`${site.origin}/next`);
  expect(await asked()).toBe(1);
  // Claude's code at work on another tab: that is Claude's step too.
  await answer(1);
  const other = await browser.user<string>('open', 'about:blank');
  await browser.claude('open', { url: draft, tab: other });
  await browser.run(`await click('#draft'); await type('x');`, { tab: other });
  const across = await browser.run(
    `const there = await tab(${JSON.stringify(other)}); await there.goto(${JSON.stringify(`${site.origin}/next`)}); return there.page.url();`,
    { tab: id },
  );
  expect(across.text.split('\n\n')[0]).toBe(`${site.origin}/next`);
  expect((await browser.claude('snapshot', { tab: other })).text).toContain(`Note: ${said}`);
  await browser.user('close', other);
  const typedIn = async () => {
    const tab = await browser.user<string>('open', 'about:blank');
    await browser.claude('open', { url: draft, tab });
    await browser.run(`await click('#draft'); await type('typed');`, { tab });
    return tab;
  };
  const isOpen = async (tab: string) =>
    (await browser.state()).tabs.some((one: any) => one.id === tab);
  // Claude's close of such a tab neither asks nor waits for the page.
  const claudes = await typedIn();
  await browser.claude('tabs', { close: claudes });
  expect(await isOpen(claudes)).toBe(false);
  expect(await asked()).toBe(0);
  // The user's close asks, as a browser does. Staying keeps the tab and what was typed in it.
  const users = await typedIn();
  await browser.user('close', users);
  await expect.poll(asked).toBe(1);
  await new Promise((done) => setTimeout(done, 500));
  expect(await isOpen(users)).toBe(true);
  expect(await browser.inTab(draft, `document.getElementById('draft').value`)).toBe('typed');
  // Leaving closes it.
  await answer(0);
  await browser.user('close', users);
  await expect.poll(() => isOpen(users)).toBe(false);
  expect(await asked()).toBe(1);
  // A page that does not ask closes without a word; so does one that does not answer (its beforeunload runs on
  // for seconds), though Claude has used its tab and so is attached to it, which keeps Chromium waiting for it.
  // It is on a site of its own, whose busy process holds no other page up.
  await answer(1);
  const quiet = await browser.user<string>('open', `${site.origin}/next`);
  await browser.user('close', quiet);
  await expect.poll(() => isOpen(quiet)).toBe(false);
  const elsewhere = site.origin.replace('127.0.0.1', 'localhost');
  await browser.user('setSite', elsewhere, 'allow');
  const stuck = await browser.user<string>('open', 'about:blank');
  await browser.claude('open', { url: `${elsewhere}/stuck-leaving`, tab: stuck });
  await browser.user('close', stuck);
  await expect.poll(() => isOpen(stuck), { timeout: 3500 }).toBe(false);
  expect(await asked()).toBe(0);
});

test('Claude works a page while the window is minimized, and while another tab is the one in view', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/widgets` });
  const mine = /^Tab (\S+)/.exec(opened.text)![1];
  // The user looks at another tab; then puts the whole window away.
  const theirs = await browser.user<string>('open', `${site.origin}/next`);
  await browser.user('select', theirs);
  await browser.application.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.minimize();
  });
  const result = await browser.run(
    `await click('#plain');
     await hover('#hover');
     await click('#load');
     const late = await text(await wait('#loaded'));
     const swapped = await drag('#a', '#b');
     return {
       plain: await text('#plain'),
       caption: await text('#caption'),
       late,
       letters: await page.$$eval('.column', (all) => all.map((el) => el.textContent)),
       drawn: await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done('a frame was drawn')))),
     };`,
    { tab: mine },
  );
  expect(result.error, result.text).toBe(false);
  expect(returned(result)).toEqual({
    plain: 'plain clicked',
    caption: 'name: user2',
    late: 'Loaded late',
    letters: ['B', 'A'],
    drawn: 'a frame was drawn',
  });
  // A picture of it is still a picture of the page.
  const picture = await browser.claude('screenshot', { tab: mine });
  expect(picture.pictures).toBe(1);
  // The user's tab stayed the one in view.
  expect((await browser.state()).active).toBe(theirs);
  await browser.application.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.restore();
  });
  await browser.user('close', theirs);
});

test('the tabs of the last run are there again, and Claude can take one up before the user has looked at it', async () => {
  test.setTimeout(120_000);
  // Two tabs left open: one in view, one behind it.
  await browser.claude('open', { url: `${site.origin}/form` });
  // And one whose page asks to confirm leaving it: the program's end neither asks the user nor waits for it
  // (were the user asked, the answer here is to stay, which would hold the end up).
  await browser.claude('open', { url: `${site.origin}/unsaved`, newTab: true });
  await browser.run(`await click('#draft'); await type('typed');`);
  const asked = resolve('.local/ui-test/asked-at-quit');
  rmSync(asked, { force: true });
  await browser.application.evaluate(({ dialog }, file) => {
    dialog.showMessageBoxSync = (() => {
      process.getBuiltinModule('node:fs').writeFileSync(file, 'asked');
      return 1;
    }) as unknown as typeof dialog.showMessageBoxSync;
  }, asked);
  const behind = await browser.user<string>('open', `${site.origin}/long`);
  await browser.user('select', behind);
  const kept = (await browser.state()).tabs.map((tab: any) => tab.url);
  expect(kept).toEqual(expect.arrayContaining([`${site.origin}/form`, `${site.origin}/long`]));
  // What the program writes down of its tabs is written a moment after they change.
  await new Promise((done) => setTimeout(done, 1500));
  await browser.close();
  expect(existsSync(asked)).toBe(false);

  browser = await startBrowser('profile-browser-work', { keep: true });
  const state = await browser.state();
  expect(state.tabs.map((tab: any) => tab.url)).toEqual(kept);
  const form = state.tabs.find((tab: any) => tab.url.endsWith('/form'));
  // The site is still open to Claude, and a tab that has not been shown yet answers at once.
  const started = Date.now();
  const taken = await browser.claude('snapshot', { tab: form.id });
  expect(taken.text).toContain('- button "Send order"');
  expect(Date.now() - started).toBeLessThan(15_000);
  const ref = refIn(taken.text, /textbox "Customer name"/);
  expect(
    (await browser.run(`return await fill('${ref}', 'after the restart');`, { tab: form.id })).text,
  ).toBe('after the restart');
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CdpPage } from 'puppeteer-core';
import ts from 'typescript';
import {
  coveredSaid,
  createToolbox,
  matchesSaid,
  notTaken,
  pageError,
} from '../electron/browser-toolbox.mjs';

// The parts of the helpers of `run` that are worked out from what the page answered, without a page.

test('a field that did not take the text: still empty, or still what it was', () => {
  assert.equal(notTaken('', '', 'Beijing'), 'is still empty');
  assert.equal(notTaken('old', 'old', 'new'), 'still reads "old"');
  // Taken, in its own form or as it was.
  assert.equal(notTaken('', '555-1234', '5551234'), null);
  assert.equal(notTaken('same', 'same', 'same'), null);
  // Emptied, as asked.
  assert.equal(notTaken('old', '', ''), null);
});

test('several elements alike are named a line each, the rest counted', () => {
  const one = { ref: 'e5', tag: '<li.item>', words: 'Zhejiang', where: 'under "Basic", in view' };
  const two = { ref: null, tag: '<td>', words: '', where: 'below the view' };
  assert.equal(
    matchesSaid([one, two], 7),
    '- e5 <li.item> "Zhejiang" — under "Basic", in view\n- <td> — below the view\n- … and 5 more',
  );
});

test('what covers an element is said with the way to read it: by its reference, its id, or a snapshot', () => {
  const frame = {
    tag: '<iframe#login>',
    selector: '#login',
    said: 'frame "Sign in", from a.example, over 80% of the view',
  };
  assert.equal(
    coveredSaid('click(e3 button "Buy")', frame, 'e9'),
    `click(e3 button "Buy"): the element is covered by <iframe#login> [e9] (frame "Sign in", from a.example, over 80% of the view), which would take the click. Read it with snapshot({ within: "e9" }) to see what it is and how it closes; if what it asks is the user's to answer (signing in, consent), handoff.`,
  );
  assert.match(
    coveredSaid('click("#buy")', frame, null),
    /Read it with snapshot\(\{ within: "#login" \}\)/,
  );
  assert.match(
    coveredSaid('click("#buy")', { tag: '<div.mask>', selector: '', said: '' }, null),
    /covered by <div\.mask>, which would take the click\. Find it in a snapshot/,
  );
  assert.doesNotMatch(coveredSaid('click("#buy")', frame, 'e9'), /force/);
});

test('an error about the page is marked as such', () => {
  assert.equal(pageError('Nothing on the page matches "#x"').aboutPage, true);
  assert.equal(new Error('x').aboutPage, undefined);
});

test("what the model is told to call is there: a helper of run, or a method of Puppeteer's page", () => {
  const helpers = Object.keys(
    createToolbox({ kept: {} }).toolbox({ page: {}, tab: {} }, { logs: [] }, {}),
  );
  const called = [];
  for (const name of ['agent', 'inspect', 'mcp', 'record', 'snapshot', 'toolbox']) {
    const file = new URL(`../electron/browser-${name}.mjs`, import.meta.url);
    const source = ts.createSourceFile(name, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    // The words of every string and template: what is said to the model is among them.
    const visit = (node) => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node))
        for (const [, page, helper] of node.text.matchAll(
          /(?:\bpage\.([\w$]+)|\bawait ([A-Za-z_]\w*))\(/g,
        ))
          called.push({ name, page, helper });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.ok(called.some((one) => one.helper === 'goto'));
  assert.ok(called.some((one) => one.page === 'reload'));
  const missing = called.filter(({ page, helper }) =>
    page ? typeof CdpPage.prototype[page] !== 'function' : !helpers.includes(helper),
  );
  assert.deepEqual(missing, []);
});

test('tab() of no new tab is null; a helper not awaited is named in the error it leads to', async () => {
  const { explained } = await import('../electron/browser-toolbox.mjs');
  const vm = await import('node:vm');
  const deps = {
    kept: {},
    nameOf: (_session, what) => JSON.stringify(what),
    otherSession: async () => null,
    saveFile: async () => 'saved',
  };
  const run = async (code) => {
    const out = { logs: [], images: [] };
    const context = vm.createContext(
      createToolbox(deps).toolbox({ page: {}, tab: { id: 't1' } }, out, {
        cleanup: [],
        under: [],
      }),
    );
    try {
      return await new vm.Script(`(async () => {\n${code}\n})()`).runInContext(context);
    } catch (error) {
      return explained(error, out).message;
    }
  };
  assert.equal(await run(`return (await tab()) ?? 'none';`), 'none');
  // Not awaited: a promise is never null, and what is read off it is not there.
  assert.equal(
    await run(`const other = tab() ?? 'none'; return other.page.url();`),
    "Cannot read properties of undefined (reading 'url') (tab(...) was not awaited: it is a promise, and its .page was read. Write (await tab(...)).page.)",
  );
  assert.match(
    await run(`const other = tab() ?? 'none'; await other.click('#go');`),
    /^tab\(\.\.\.\)\.click: tab\(\) gave null: the page opened no new tab\. Await it to have the null: \(await tab\(\)\) \?\? /,
  );
  assert.match(
    await run(`const where = save('a.txt', 'x'); return where.trim();`),
    /where\.trim is not a function \(save\(\.\.\.\) was not awaited: it is a promise, and its \.trim was read\. Write \(await save\(\.\.\.\)\)\.trim\.\)$/,
  );
  // Awaited, nothing is added to an error of the code's own.
  assert.equal(
    await run(`const where = await save('a.txt', 'x'); return where.nothing();`),
    'where.nothing is not a function',
  );
});

test("what is the page's alone, used in the code of a run, is pointed to page.evaluate", async () => {
  const { explained } = await import('../electron/browser-toolbox.mjs');
  const vm = await import('node:vm');
  const failed = (code) => {
    try {
      new vm.Script(code).runInContext(vm.createContext({}));
    } catch (error) {
      return explained(error, {}).message;
    }
  };
  assert.equal(
    failed(`document.title`),
    'document is not defined (document is only in the page: use it inside page.evaluate(() => …).)',
  );
  assert.match(
    failed(`localStorage.getItem('a')`),
    /^localStorage is not defined \(localStorage is only in the page/,
  );
  assert.match(failed(`fetch('/api')`), /^fetch is not defined \(fetch is only in the page/);
  // A name of the code's own is its own mistake.
  assert.equal(failed(`counter + 1`), 'counter is not defined');
});

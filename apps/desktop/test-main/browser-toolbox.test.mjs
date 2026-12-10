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

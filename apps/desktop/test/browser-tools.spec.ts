import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { refIn, returned, startBrowser, startSite } from './browser-helpers.ts';
import type { Browser, Site } from './browser-helpers.ts';

// The tools Claude is given for the built-in browser, used as Claude uses them, on pages of a site on this
// computer: reading a page, acting on it, and what is said when a step cannot be done. The program runs with its
// window not shown throughout, as it is when Claude works a page the user is not looking at.

test.describe.configure({ mode: 'serial' });
test.skip(process.platform !== 'win32', 'Windows desktop test');

let browser: Browser;
let site: Site;
const downloads = resolve('.local/ui-test/browser-tools-downloads');

test.beforeAll(async () => {
  test.setTimeout(120_000);
  site = await startSite('Tools');
  rmSync(downloads, { recursive: true, force: true });
  mkdirSync(downloads, { recursive: true });
  browser = await startBrowser('profile-browser-tools');
  await browser.user('setSite', site.origin, 'allow');
  await browser.application.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [chosen],
    })) as typeof dialog.showOpenDialog;
  }, downloads);
  await browser.user('chooseDownloadDir');
  await browser.user('settings', { agentDownloads: 'allow' });
});
test.afterAll(async () => {
  await browser?.close();
  await site?.close();
});

const inPage = <T>(script: string) => browser.inTab<T>(site.origin, script);

test('a form is read, filled by the references it was read with, and sent', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/form` });
  expect(opened.text).toMatch(/^Tab t\d+\nPage: Site Tools\nURL: /);
  // A control says what it is, its name, its reference and what it holds.
  expect(opened.text).toMatch(/- textbox "Controlled" \[e\d+\] value="old"/);
  expect(opened.text).toMatch(
    /- combobox "Size" \[e\d+\].* value="Small" options: "Small", "Medium", "Large"/,
  );
  expect(opened.text).toMatch(/- textbox "Coupon" \[e\d+\] \[disabled\]/);
  const name = refIn(opened.text, /textbox "Customer name"/);
  const size = refIn(opened.text, /combobox "Size"/);
  // A field that is disabled says so, and is not waited for beyond the time given.
  const closed = await browser.run(`await fill('#coupon', 'x', { timeout: 600 });`);
  expect(closed.error).toBe(true);
  expect(closed.text).toMatch(/fill\("#coupon"\).*: the element is disabled/);
  const result = await browser.run(
    `await fill('${name}', 'Ada Lovelace');
     const controlled = await fill('#controlled', 'new value');
     await fill('aria/Comments', 'Ring twice.');
     const size = await select('${size}', 'Large');
     const day = await fill('[name=day]', '2027-03-15');
     const time = await fill('[name=time]', '18:30');
     const amount = await fill('[name=amount]', '3.5');
     await click('#gift');
     await click('aria/Cash');
     await click('#unlock');
     await fill('#coupon', 'SPRING');
     await click('text/Send order');
     await wait(() => document.getElementById('result').textContent);
     return { controlled, size, day, time, amount, said: await text('#result'), field: await text('#coupon') };`,
  );
  expect(result.error).toBe(false);
  expect(returned(result)).toEqual({
    controlled: 'new value',
    size: ['Large'],
    day: '2027-03-15',
    time: '18:30',
    amount: '3.5',
    said: 'Order 7 received',
    // What a field reads is what it holds.
    field: 'SPRING',
  });
  // What the server was sent: the field a framework keeps, the checkbox drawn by its label, the field that
  // was waited for until it could be filled.
  expect(JSON.parse(site.asked('/order').at(-1)!.body)).toEqual({
    customer: 'Ada Lovelace',
    controlled: 'new value',
    comments: 'Ring twice.',
    size: 'l',
    day: '2027-03-15',
    time: '18:30',
    amount: '3.5',
    gift: 'on',
    pay: 'cash',
    coupon: 'SPRING',
  });
  // Choosing what a select does not have names what it has.
  const wrong = await browser.run(`await select('${size}', 'Huge');`);
  expect(wrong.text).toMatch(
    /there is no option "Huge"\. Its options: Small \(value "s"\), Medium/,
  );
  // The wrong step for the element says which is right.
  expect((await browser.run(`await fill('#gift', 'x');`)).text).toMatch(
    /a checkbox cannot be filled\. Click it\./,
  );
  expect((await browser.run(`await select('${name}', 'x');`)).text).toMatch(
    /that is a <input>, not a <select>/,
  );
});

test('a step waits for its element, and says plainly why when it cannot act', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  // What appears late is waited for.
  const late = await browser.run(`await click('#load'); return await text(await wait('#loaded'));`);
  expect(late.text).toMatch(/^Loaded late/);
  // Nothing matches: said soon, with what to do.
  const started = Date.now();
  const none = await browser.run(`await click('#nope');`);
  expect(none.error).toBe(true);
  expect(none.text).toMatch(
    // With what may be why, where that can be known: this page has shadow roots, which CSS stops at.
    /Nothing on the page matches "#nope" \(looked for 3s, in frames too\)\. \(This page has shadow roots, which a CSS selector does not reach into: [^)]*\) Take a snapshot/,
  );
  expect(Date.now() - started).toBeLessThan(9000);
  expect((await browser.run(`await click('p[');`)).text).toMatch(/"p\[" is not a valid selector/);
  // Not seen: said with what the selector matched.
  const hidden = await browser.run(`await click('#hidden-copy', { timeout: 600 });`);
  expect(hidden.text).toMatch(
    /click\("#hidden-copy"\), which matched <p#hidden-copy> \("Item 1"\): the element is on the page but cannot be seen: it is not drawn/,
  );
  // Covered: said with what covers it; nothing was clicked.
  const covered = await browser.run(
    `await page.evaluate(() => { document.getElementById('veil').hidden = false; });
     await click('#plain', { timeout: 600 });`,
  );
  expect(covered.text).toContain(
    'the element is covered by <div#veil> (reading "Veil", over 100% of the view), which would take the click.',
  );
  expect(await inPage('document.getElementById("plain").textContent')).toBe('Plain box');
  await inPage('document.getElementById("veil").hidden = true');
  // Under a bar that stays at the bottom of the window: scrolled clear of it, then clicked.
  const low = await browser.run(
    `// The button brought to the bottom edge of the window, where the bar lies over it.
     await page.evaluate(() => scrollBy(0, document.getElementById('low').getBoundingClientRect().bottom - innerHeight + 10));
     const under = await page.evaluate(() => { const box = document.getElementById('low').getBoundingClientRect(); return document.elementFromPoint(box.x + 5, box.y + 5).id; });
     await click('#low');
     return under + ' / ' + (await text('#low'));`,
  );
  expect(low.text).toMatch(/^sticky \/ low clicked/);
  // A reference to what is gone.
  const page = await browser.claude('snapshot');
  const ref = refIn(page.text, /button "Load"/);
  await inPage('document.getElementById("load").remove()');
  const gone = await browser.run(`await click('${ref}');`);
  expect(gone.text).toContain(
    `${ref} is from an earlier state of the page and is not on it any more: the page drew that part again.`,
  );
});

test('of several matches, the one that is seen and says just the words is the one meant', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  // "Toggle All" comes first and has the words in it; "All" says just them.
  await browser.run(`await click('text/All');`);
  expect(await inPage('location.hash')).toBe('#all');
  // The first "Item 1" of the page is not shown.
  const item = await browser.run(
    `return await (await wait('text/Item 1')).evaluate((el) => el.className);`,
  );
  expect(item.text).toMatch(/^item/);
});

test('of several called the same, a step means what is in the open sheet, names the rest, and says when it chose', async () => {
  await browser.claude('open', { url: `${site.origin}/matching` });
  // Among what can be acted on, an item of a list says its words, and an icon alone what its markup calls it.
  const acted = await browser.claude('snapshot', { interactive: true });
  expect(acted.text).toMatch(
    /- listitem: Write the notes\n\s+- checkbox "Done" \[e\d+\]\n\s+- listitem: Fix the redirect\n\s+- checkbox "Done" \[e\d+\]/,
  );
  expect(acted.text).toMatch(/- button \(unnamed: #gen \.fa-refresh\) \[e\d+\]/);
  // A link and two fields are called "Email": none is guessed at, each is named, and the one meant is written
  // to by its reference.
  const values = `await page.$$eval('input[id]', (all) => all.map((el) => el.id + '=' + el.value).join(' '))`;
  const three = await browser.run(`await fill('aria/Email', 'a@b.c');`);
  expect(three.error).toBe(true);
  expect(three.text).toContain('fill("aria/Email"): 3 elements match "aria/Email" equally well');
  for (const one of ['<a#email-link>', '<input#first-email>', '<input#second-email>'])
    expect(three.text).toContain(one);
  expect(await inPage(`document.getElementById('first-email').value`)).toBe('');
  const first = /- (e\d+) <input#first-email>/.exec(three.text)![1];
  const filled = await browser.run(`await fill('${first}', 'a@b.c'); return ${values};`);
  expect(filled.text).toContain('first-email=a@b.c second-email= notes= sheet-email=');
  // One match: nothing is said about choosing.
  const one = await browser.run(`await fill('aria/Notes', 'n'); return ${values};`);
  expect(one.text).toContain('notes=n');
  expect(one.text).not.toContain('elements alike');
  // A sheet over the page: its field and its button are the ones meant, not those behind it, by name and
  // by words alike.
  const hits = `[document.getElementById('sheet-save').dataset.hit ?? '', document.getElementById('outer-save').dataset.hit ?? '']`;
  const sheet = await browser.run(
    `await click('#open'); await fill('aria/Email', 'in@sheet'); await click('aria/Save');
     const named = await page.evaluate(() => ${hits});
     await page.evaluate(() => { delete document.getElementById('sheet-save').dataset.hit; });
     await click('text/Save');
     return { named, worded: await page.evaluate(() => ${hits}), values: ${values} };`,
  );
  const got = returned(sheet);
  expect(got.named).toEqual(['1', '']);
  expect(got.worded).toEqual(['1', '']);
  expect(got.values).toBe('first-email=a@b.c second-email= notes=n sheet-email=in@sheet');
  expect(sheet.text).not.toContain('elements alike');
  // What is no file input is not uploaded to: said, with what to give.
  const up = await browser.run(`await upload('#notes', 'C:/nothing.txt');`);
  expect(up.error).toBe(true);
  expect(up.text).toMatch(
    /upload\("#notes"\): that is a text, not a file input\. Give the <input type="file"> itself/,
  );
  // A condition is given 30 s unless told otherwise, not the 5 s of a step.
  const later = await browser.run(
    `await page.evaluate(() => setTimeout(() => { window.lateFlag = true; }, 6000));
     await wait(() => window.lateFlag); return 'came';`,
  );
  expect(later.text).toBe('came');
  // A condition that does not come true: said as that, with where it is evaluated.
  const never = await browser.run(`await wait(() => false, { timeout: 300 });`);
  expect(never.error).toBe(true);
  expect(never.text).toMatch(
    /wait: the condition was not true within 0\.3 s\. It is evaluated in the page, so it sees the page's own variables/,
  );
  // A region the page does not mark is not waited for long, and the time said is the time taken.
  const started = Date.now();
  const region = await browser.run(`await click('article');`);
  expect(region.text).toMatch(
    /Nothing on the page matches "article" \(looked for 0\.8s, in frames too\)\. \(This page marks no article region\.\)/,
  );
  expect(Date.now() - started).toBeLessThan(3000);
});

test('the pointer and the keyboard: hover, right-click, double-click, keys, a plain element made to be clicked', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/widgets` });
  // An element with a click handler and no role is given a reference like a control.
  const plain = refIn(opened.text, /clickable \[e\d+\]: Plain box/);
  const result = await browser.run(
    `const out = {};
     await hover('#hover'); out.hover = await text('#caption');
     await click('#menu', { button: 'right' }); out.menu = await text('#menu');
     await click('#edit', { count: 2 }); out.edit = await text('#edit');
     await click('#keys');
     await press('Control+A'); out.combo = await text('#pressed');
     await press('Shift+Tab'); out.shift = await text('#pressed');
     await click('#keys'); await type('hi'); out.typed = await text('#keys');
     await click('${plain}'); out.plain = await text('#plain');
     return out;`,
  );
  expect(returned(result)).toEqual({
    hover: 'name: user2',
    menu: 'context menu opened',
    edit: 'editing',
    combo: 'Control+a',
    shift: 'Shift+Tab',
    typed: 'hi',
    plain: 'plain clicked',
  });
  expect((await browser.run(`await press('Hyper+A');`)).text).toMatch(/"Hyper" is not a modifier/);
  // What a run left held is let go before the next: a button never released, a modifier held down.
  await browser.run(`await page.mouse.down(); await page.keyboard.down('Control'); return 1;`);
  const after = await browser.run(
    `await click('#keys'); await fill('#keys', ''); await type('abc'); return await text('#keys');`,
  );
  expect(after.text).toBe('abc');
});

test('dragging: onto another element, and by a distance', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  const result = await browser.run(
    `const swapped = await drag('#a', '#b');
     const letters = await page.$$eval('.column', (all) => all.map((el) => el.textContent));
     const before = await page.$eval('#box', (el) => [el.offsetWidth, el.offsetHeight]);
     const pulled = await drag('#grip', { by: { x: 40, y: 30 } });
     const after = await page.$eval('#box', (el) => [el.offsetWidth, el.offsetHeight]);
     return { letters, before, after, swapped, pulled };`,
  );
  const out = returned(result);
  expect(out.letters).toEqual(['B', 'A']);
  expect(out.after).toEqual([out.before[0] + 40, out.before[1] + 30]);
  // Where the pointer went, and where what was dragged is now.
  expect(out.pulled.to.x - out.pulled.from.x).toBe(40);
  expect(out.pulled.now.width).toBe(14);
  expect((await browser.run(`await drag('#a');`)).text).toMatch(
    /to is an element \(reference or selector\), a place on the page/,
  );
  // { timeout } is a step's own as much as a click's: the steps that read, and drag, wait no longer than it.
  const quick = await browser.run(
    `const out = [];
     for (const step of [
       () => text('#nope', { timeout: 300 }),
       () => html('#nope', { timeout: 300 }),
       () => scroll('#nope', { timeout: 300 }),
       () => drag('#nope', '#b', { timeout: 300 }),
     ]) {
       const started = Date.now();
       const said = await step().then(() => 'done', (error) => /looked for [\\d.]+s/.exec(error.message)?.[0]);
       out.push([said, Date.now() - started < 2000]);
     }
     return out;`,
  );
  expect(returned(quick)).toEqual(Array(4).fill(['looked for 0.3s', true]));
  // A drag whose end is not there fails before the button is pressed: nothing is left held down, and the
  // pointer moving on drags nothing.
  const failed = await browser.run(
    `await page.evaluate(() => { window.held = 0; addEventListener('mousedown', () => { window.held += 1; }); addEventListener('mouseup', () => { window.held -= 1; }); });
     const size = () => page.$eval('#box', (el) => el.offsetWidth + 'x' + el.offsetHeight);
     const before = await size();
     const said = await drag('#grip', '#nope', { timeout: 300 }).then(() => 'dragged', (error) => error.message);
     await page.mouse.move(5, 5, { steps: 4 });
     const held = await page.evaluate(() => window.held);
     const same = before === (await size());
     const again = await drag('#grip', { by: { x: 10, y: 10 } });
     // An element handle is an end as a selector is.
     await drag('#a', await page.$('#b'));
     const letters = await page.$$eval('.column', (all) => all.map((el) => el.textContent));
     return { said, held, same, again: again.to.x - again.from.x, letters };`,
  );
  expect(returned(failed)).toEqual({
    said: expect.stringContaining('Nothing on the page matches "#nope"'),
    held: 0,
    same: true,
    again: 10,
    letters: ['A', 'B'],
  });
});

test('frames and shadow trees are read and acted on like the rest of the page', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/widgets` });
  expect(opened.text).toContain('Text in the shadow');
  expect(opened.text).toContain('Inside the frame');
  const deep = refIn(opened.text, /button "Shadow button"/);
  const inFrame = refIn(opened.text, /button "Frame button"/);
  const editor = refIn(opened.text, /editable "Editor" \[e\d+\] value="Draft"/);
  const result = await browser.run(
    `await click('${deep}');
     await click('${inFrame}');
     const wrote = await fill('${editor}', 'Hello there');
     return {
       wrote,
       whole: await text(),
       frame: await text('#inner'),
       // A selector is looked for in frames too.
       byText: await (await wait('text/frame clicked')).evaluate((el) => el.localName),
       markup: await html('shadow-card'),
     };`,
  );
  const out = returned(result);
  expect(out.wrote.trim()).toBe('Hello there');
  expect(out.whole).toContain('shadow clicked');
  expect(out.whole).toContain('frame clicked');
  expect(out.frame).toContain('Hello there');
  expect(out.byText).toBe('button');
  expect(out.markup).toContain('<shadow-card> (shadow root)');
  expect(out.markup).toContain('<button id="deep">shadow clicked');
  // A frame is not a field.
  expect((await browser.run(`await fill('#inner', 'x');`)).text).toMatch(
    /that is a frame, not a field/,
  );
});

test('things made of plain elements: what only listens for a click, a part by its role, words across links', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/plain` });
  // A choice that nothing but its listener marks as one has a reference.
  expect(opened.text).toMatch(
    /- clickable \[e\d+\]: United Arab Emirates\n\s*- clickable \[e\d+\]: United Kingdom/,
  );
  const byRef = await browser.run(
    `await click('${refIn(opened.text, /clickable .*United Arab Emirates/)}'); return await text('#picked');`,
  );
  expect(byRef.text).toMatch(/^picked United Arab Emirates/);
  // A part of the page by the role a snapshot names it with, though no element of that name is there.
  const part = await browser.run(
    `return [await text('main'), (await snapshot({ within: 'main' })).split('\\n')[2]];`,
  );
  expect(returned(part)[0]).toMatch(/^Lead text/);
  expect(returned(part)[1]).toMatch(/^- main \[e\d+\]/);
  // Words that run across links are found as they read.
  const found = await browser.claude('find', { text: 'maxlength and minlength attributes' });
  expect(found.text).toMatch(/^1 line with "maxlength and minlength attributes"/);
  expect(found.text).toMatch(/The \[maxlength\]\(e\d+\) and \[minlength\]\(e\d+\) attributes/);
});

test('a long list of what was found is given a lot at a time', async () => {
  await browser.claude('open', { url: `${site.origin}/long` });
  const first = await browser.claude('find', {
    text: '/^- heading "Chapter/',
    limit: 3,
    context: 0,
  });
  expect(first.text).toMatch(
    /^40 lines with \/\^- heading "Chapter\/ \(the first 3 shown; the rest: from: 4\), each under its heading and what it is in \(no lines after it\):/,
  );
  expect(first.text.match(/- heading "Chapter \d+"/g)).toEqual([
    '- heading "Chapter 1"',
    '- heading "Chapter 2"',
    '- heading "Chapter 3"',
  ]);
  const next = await browser.claude('find', {
    text: '/^- heading "Chapter/',
    limit: 2,
    from: 4,
    context: 1,
  });
  expect(next.text).toMatch(
    /\(the 4th to 5th shown; the rest: from: 6\), each under its heading and what it is in \(with the 1 line after it\):/,
  );
  expect(next.text.match(/- heading "Chapter \d+"/g)).toEqual([
    '- heading "Chapter 4"',
    '- heading "Chapter 5"',
  ]);
  expect((await browser.claude('find', { text: '/^- heading "Chapter/', from: 99 })).text).toBe(
    'There are 40 lines with /^- heading "Chapter/; none from the 99th on.',
  );
  expect(
    (await browser.claude('find', { text: '/^- heading "Chapter/', from: 21, limit: 2 })).text,
  ).toContain('(the 21st to 22nd shown; the rest: from: 23)');
});

test('a page with a frame from another site: the frame is read and worked, and the page is followed where it goes next', async () => {
  // Two hosts are two sites to the browser, and the frame of one in the other a page of its own.
  const other = await startSite('Other', 'localhost');
  await browser.user('setSite', other.origin, 'allow');
  try {
    const opened = await browser.claude('open', {
      url: `${site.origin}/across?to=${encodeURIComponent(`${other.origin}/widgets`)}`,
    });
    expect(opened.text).toMatch(/- frame "Elsewhere" \[e\d+\] \(http:\/\/localhost:\d+\/widgets\)/);
    // Read, by the snapshot and by a session of the code's own; and acted on by its reference.
    const keys = refIn(opened.text, /textbox "Keys"/);
    const worked = await browser.run(
      `const session = await page.createCDPSession();
       await session.send('DOM.enable');
       await fill('${keys}', 'typed across');
       const frame = page.frames().find((one) => one.url().includes('/widgets'));
       return { frames: page.frames().length, inFrame: await frame.evaluate(() => document.getElementById('keys').value) };`,
    );
    expect(returned(worked)).toEqual({ frames: 3, inFrame: 'typed across' });
    // The page goes on to another, and to a third on the other site: each is known at once for what it is.
    const started = Date.now();
    const went = await browser.run(
      `const out = [];
       await click('#on'); await wait('text/Next page of Tools'); out.push(page.url());
       await goto(${JSON.stringify(`${other.origin}/next`)}); out.push(page.url(), await page.title());
       await goto(${JSON.stringify(`${site.origin}/next`)}); out.push(page.url(), page.frames().length);
       return out;`,
    );
    expect(returned(went)).toEqual([
      `${site.origin}/next`,
      `${other.origin}/next`,
      'Site Other',
      `${site.origin}/next`,
      1,
    ]);
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    await other.close();
  }
});

test('a page is read at once whatever state its frames are in', async () => {
  const started = Date.now();
  const opened = await browser.claude('open', { url: `${site.origin}/embeds` });
  expect(Date.now() - started).toBeLessThan(12_000);
  expect(opened.text).toContain('- heading "Embeds"');
  // The frame that loaded is read in its place; the others are there, empty or left out, and the page goes on.
  expect(opened.text).toMatch(
    /- frame "Good" \[e\d+\] \(http:\S+\/next\)\n\s+- heading "Next page of Tools"/,
  );
  expect(opened.text).toMatch(/- frame "Refused"/);
  expect(opened.text).toMatch(/- frame "Never"/);
  expect(opened.text).toContain('After the frames');
  // And again, as fast.
  const again = Date.now();
  expect((await browser.claude('snapshot')).text).toContain('After the frames');
  expect(Date.now() - again).toBeLessThan(5_000);
});

// A confirm can only be answered with the ID the tool returned with the question.
function question(result: { text: string }) {
  const id = /dialog\.accept\("([\w-]+)"\)/.exec(result.text)?.[1];
  expect(id, result.text).toBeTruthy();
  return JSON.stringify(id);
}

test('what a page asks: an alert is read and accepted, a confirm is left for the code to answer', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  const alerted = await browser.run(`await click('#alert'); return 'went on';`);
  expect(alerted.text).toMatch(/^went on/);
  expect(alerted.text).toContain('The page showed an alert: "Saved!".');
  // The step that opens a question ends there, with the question in hand.
  const asked = await browser.run(`await click('#confirm'); return [dialog.type, dialog.message];`);
  expect(returned(asked)).toEqual(['confirm', 'Delete it?']);
  expect(asked.text).toContain('The page is asking (confirm): "Delete it?"');
  // Until it is answered the page does nothing: the other tools say so.
  expect((await browser.claude('snapshot')).text).toContain('The page is asking (confirm)');
  const answered = await browser.run(
    `await dialog.accept(${question(asked)}); return await text('#answer');`,
  );
  expect(answered.text).toMatch(/^deleted/);
  const again = await browser.run(`await click('#confirm');`);
  const refused = await browser.run(
    `await dialog.dismiss(${question(again)}); return await text('#answer');`,
  );
  expect(refused.text).toMatch(/^kept/);
  // Keys the page answers with a question return with it open, as a click does.
  const pressed = await browser.run(
    `await click('#ask'); await press('Enter'); return [dialog.type, dialog.message];`,
  );
  expect(returned(pressed)).toEqual(['confirm', 'Send it?']);
  expect(
    (await browser.run(`await dialog.dismiss(${question(pressed)}); return await text('#answer');`))
      .text,
  ).toMatch(/^not sent/);
  const typed = await browser.run(`await click('#ask'); await type('?'); return dialog.message;`);
  expect(typed.text.split('\n\n')[0]).toBe('Why?');
  expect(
    (await browser.run(`await dialog.accept(${question(typed)}); return await text('#answer');`))
      .text,
  ).toMatch(/^why yes/);
  expect((await browser.run(`await dialog.accept();`)).text).toMatch(/Missing or stale dialog ID/);
});

test('a confirm ID cannot answer a second identical question or survive takeover', async () => {
  const address = site.origin + '/widgets?twice';
  await browser.claude('open', { url: address });
  const tab = (await browser.state()).agent.tab;
  const pending = async () =>
    (await browser.state()).tabs.find((item: any) => item.id === tab)?.dialog;
  await browser.inTab(
    address,
    `document.querySelector('#confirm').onclick = () => {
    window.answers = [confirm('Same?'), confirm('Same?')];
  }; 0`,
  );
  const first = await browser.run("await click('#confirm'); return dialog.message;");
  const old = question(first);
  const a = await pending();
  expect(await browser.user('dialog', tab, a.id, false)).toBe(true);
  await expect.poll(pending).toMatchObject({ message: 'Same?', id: a.id + 1 });
  const b = await pending();
  expect(await browser.user('dialog', tab, a.id, true)).toBe(false);
  for (const code of [
    'await dialog.accept();',
    `await dialog.accept(${old});`,
    `await dialog.dismiss(${old});`,
    "await (await page.createCDPSession()).send('Page.handleJavaScriptDialog', {accept: true});",
  ]) {
    const rejected = await browser.run(code);
    expect(rejected.error, rejected.text).toBe(true);
    expect(await pending()).toEqual(b);
  }
  const current = question(await browser.claude('snapshot'));
  expect(current).not.toBe(old);
  await browser.user('takeover', true);
  await browser.user('takeover', false);
  expect((await browser.run(`await dialog.accept(${current});`)).error).toBe(true);
  expect(await pending()).toEqual(b);
  const fresh = question(await browser.claude('snapshot'));
  expect(fresh).not.toBe(current);
  const answer = await browser.run(`await dialog.dismiss(${fresh});`);
  expect(answer.error, answer.text).toBe(false);
  expect(await browser.inTab(address, 'window.answers')).toEqual([false, false]);
});

test('a confirm cannot use an answer on another tab, page or a closed tab', async () => {
  const address = site.origin + '/widgets?first';
  await browser.claude('open', { url: address, newTab: true });
  const first = (await browser.state()).agent.tab;
  const same = await browser.run("await click('#confirm'); await dialog.accept(dialog.id);");
  expect(same.text).toContain('Missing or stale dialog ID');
  const old = question(await browser.claude('snapshot'));
  const other = site.origin + '/widgets?other';
  await browser.claude('open', { url: other, newTab: true });
  const second = (await browser.state()).agent.tab;
  const next = question(await browser.run("await click('#confirm');"));
  const late = () => browser.run(`await dialog.accept(${old});`, { tab: second });
  expect((await late()).error).toBe(true);
  await browser.user('navigate', first, site.origin + '/widgets?new');
  const state = async () => (await browser.state()).tabs.find((item: any) => item.id === first);
  await expect
    .poll(state)
    .toMatchObject({ loading: false, dialog: null, url: site.origin + '/widgets?new' });
  const renewed = question(await browser.run("await click('#confirm');", { tab: first }));
  expect((await browser.run(`await dialog.accept(${old});`, { tab: first })).error).toBe(true);
  await browser.user('close', first);
  await expect.poll(state).toBeUndefined();
  expect((await browser.run(`await dialog.accept(${renewed});`, { tab: first })).error).toBe(true);
  expect((await late()).error).toBe(true);
  const good = await browser.run(`await dialog.accept(${next}); return await text('#answer');`, {
    tab: second,
  });
  expect(good.text).toMatch(/^deleted/);
  await browser.user('close', second);
});

test("a page's alert or confirm waits in its tab, for the user or for Claude", async () => {
  const address = `${site.origin}/widgets`;
  await browser.claude('open', { url: address });
  const tabOf = async () =>
    (await browser.state()).tabs.find((tab: any) => tab.url.startsWith(address));
  // One Claude's step opened and answered is not left in the tab.
  await browser.run(`await click('#alert');`);
  expect((await tabOf()).dialog).toBeNull();
  // One the page opens later is shown there, and the user answers it; Claude is told how.
  await browser.inTab(address, `setTimeout(() => document.getElementById('confirm').click()); 0`);
  await expect
    .poll(async () => (await tabOf())?.dialog)
    .toMatchObject({ type: 'confirm', message: 'Delete it?', site: site.origin });
  const { id, dialog } = await tabOf();
  expect(await browser.user('dialog', id, dialog.id, false)).toBe(true);
  // An answer to it given again, as Claude's might come late, is not given to anything else.
  expect(await browser.user('dialog', id, dialog.id, true)).toBe(false);
  const told = await browser.run(`return await text('#answer');`);
  expect(told.text).toMatch(/^kept/);
  expect(told.text).toContain(`The user answered the page's confirm "Delete it?": Cancel.`);
  // An alert the user leaves open is closed by Claude's next call.
  await browser.inTab(address, `setTimeout(() => document.getElementById('alert').click()); 0`);
  await expect.poll(async () => (await tabOf())?.dialog?.message).toBe('Saved!');

  expect((await browser.claude('snapshot')).text).toContain(
    'Since your last step the page showed an alert: "Saved!". It was closed.',
  );
  expect((await tabOf()).dialog).toBeNull();
  // One shown before Claude's session is on the page holds nothing up, and is closed the same way.
  const other = `${site.origin}/widgets?again`;
  const tab = await browser.user<string>('open', other);
  await browser.inTab(other, `setTimeout(() => document.getElementById('alert').click()); 0`);
  await expect
    .poll(async () => (await browser.state()).tabs.find((item: any) => item.id === tab)?.dialog)
    .toBeTruthy();
  expect((await browser.claude('snapshot', { tab })).text).toContain(
    'Since your last step the page showed an alert: "Saved!". It was closed.',
  );
  await browser.user('close', tab);
  // A question already waiting when Claude first comes to the page belongs to the user.
  const waiting = await browser.user<string>('open', other);
  await browser.inTab(other, "setTimeout(() => confirm('Proceed?')); 0");
  const questionOf = async () =>
    (await browser.state()).tabs.find((item: any) => item.id === waiting)?.dialog;
  await expect.poll(questionOf).toBeTruthy();
  const before = await browser.claude('snapshot', { tab: waiting });
  expect(before.text).toContain('ask them to answer it');
  expect(before.text).not.toContain('dialog.accept');
  expect(await browser.user('dialog', waiting, (await questionOf()).id, false)).toBe(true);
  await browser.user('close', waiting);
});

test('a dialog over the page: given first, and named to the step it bars', async () => {
  await browser.claude('open', { url: `${site.origin}/dialog` });
  await browser.run(`await click('#show'); return 'shown';`);
  const first = await browser.claude('snapshot');
  expect(first.text).toMatch(
    /A dialog is open \(Your choices\): what is behind it can be read, but not acted on until the dialog is closed\. If what it asks is the user's to choose \(cookies, consent, terms\), leave it to them \(handoff\)\.\n- dialog "Your choices" \[e\d+\] \[modal\]\n\s+- heading "It is your choice"/,
  );
  expect(first.text).toContain('Partners may count visits.');
  // A step at what is behind it is told what is in the way.
  const barred = await browser.run(`await click('#behind', { timeout: 600 });`);
  expect(barred.error).toBe(true);
  // The dialog, named, and without a way round it.
  expect(barred.text).toMatch(/covered by <dialog#notice> \[e\d+\] \(dialog "Your choices"/);
  expect(barred.text).toContain('handoff');
  expect(barred.text).not.toContain('force: true');
  // Closed, the page is the page again.
  const closed = await browser.run(
    `await click('#agree'); await click('#behind'); return await snapshot();`,
  );
  expect(closed.text).not.toContain('A dialog is open');
  expect(closed.text).toContain('reached');
  await browser.run(`await click('#show'); return 'shown';`);
  expect((await browser.claude('snapshot')).text).toContain('Partners may count visits.');
  // Closed without a look since, and something else laid over the page: what covers it now is said.
  const veiled = await browser.run(
    `await click('#agree');
     await page.evaluate(() => { const veil = document.createElement('div'); veil.id = 'veil'; veil.style.cssText = 'position:fixed;inset:0'; document.body.append(veil); });
     return await click('#behind', { timeout: 600 }).catch((error) => error.message);`,
  );
  expect(veiled.text).toContain('covered by <div#veil>');
  expect(veiled.text).not.toContain('Your choices');
});

test('small things that keep a call from going wrong: a date written its own way, a tab not awaited, a part of the requests', async () => {
  await browser.claude('open', { url: `${site.origin}/form` });
  // A field of the browser's own takes one way of writing: written another way, it is not taken, and the
  // way is said.
  const day = await browser.run(`await fill('[name=day]', '03/14/2027'); return 'filled';`);
  expect(day.error).toBe(true);
  expect(day.text).toContain(
    'fill("[name=day]"): the field is still empty after "03/14/2027" was written into it. This field takes a date as YYYY-MM-DD.',
  );
  expect((await browser.run(`return await fill('[name=day]', '2027-03-14');`)).text).toBe(
    '2027-03-14',
  );
  // The helpers of another tab, called without waiting for the tab first.
  const other = await browser.run(
    `const next = openTab(${JSON.stringify(`${site.origin}/next`)});
     const read = await next.text('h1');
     const again = await tab((await next).id).text('h1');
     await closeTab((await next).id);
     return [read, again];`,
  );
  expect(returned(other)).toEqual(['Next page of Tools', 'Next page of Tools']);
  const wrong = await browser.run(`return await tab('t1').nothing();`);
  expect(wrong.text).toMatch(/tab\(\.\.\.\)\.nothing is not there before the tab is/);
  // The page opened no tab: tab() is null, to go on without it; not awaited, the error says so.
  expect((await browser.run(`return (await tab()) ?? 'no new tab';`)).text).toBe('no new tab');
  const unawaited = await browser.run(`const other = tab() ?? null; return other.page.url();`);
  expect(unawaited.text).toContain(
    "Error (line 1, column 48): Cannot read properties of undefined (reading 'url') (tab(...) was not awaited: it is a promise, and its .page was read. Write (await tab(...)).page.)",
  );
  const helper = await browser.run(`const words = text('h1'); return words.trim();`);
  expect(helper.text).toMatch(/words\.trim is not a function \(text\(\.\.\.\) was not awaited/);
  // The page's own names, used in the code as if it ran in the page.
  expect((await browser.run(`return document.title;`)).text).toMatch(
    /^Error \(line 1, column \d+\): document is not defined \(document is only in the page: use it inside page\.evaluate\(\(\) => …\)\.\)/,
  );
});

test('a long page is not read whole: found in, outlined, and read a section at a time', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/long` });
  expect(opened.text.length).toBeLessThan(9500);
  expect(opened.text).toMatch(
    /… \d+ more lines not shown\. Further down \(the first 12 of \d+ headings\): "Chapter/,
  );
  expect(opened.text).not.toContain('Maximum uploads');
  // A fact deep in the page, by its words.
  const fact = await browser.claude('find', { text: 'maximum uploads' });
  expect(fact.text).toMatch(/^1 line with "maximum uploads"/);
  expect(fact.text).toContain('- row: Maximum uploads | 42 a day');
  // A heading found comes with what stands under it.
  const heading = await browser.claude('find', { text: '/heading "Limits"/' });
  expect(heading.text).toMatch(/- heading "Limits" \[e\d+\] \[level=3\]\n\s*- table/);
  expect((await browser.claude('find', { text: 'no such words here' })).text).toMatch(
    /^Nothing on the page reads "no such words here"/,
  );
  // The headings alone.
  const outline = await browser.claude('snapshot', { outline: true });
  expect(outline.text).toMatch(/- "Handbook" \[e\d+\]\n {2}- "Chapter 1" \[e\d+\]/);
  expect(outline.text).toMatch(
    / {2}- "Chapter 27" \[e\d+\]\n {4}- "Limits" \[e\d+\]\n {2}- "Chapter 28"/,
  );
  expect(outline.text).not.toContain('Text of chapter');
  // One section, by the reference of its heading.
  const chapter = await browser.claude('snapshot', {
    within: refIn(outline.text, /"Chapter 27"/),
  });
  expect(chapter.text).toContain('Text of chapter 27.');
  expect(chapter.text).toContain('Maximum uploads | 42 a day');
  expect(chapter.text).not.toContain('Chapter 26');
  expect(chapter.text).not.toContain('Chapter 28');
  // A small limit is kept near, and ends by saying under which headings the rest is.
  const small = await browser.claude('snapshot', { limit: 600 });
  expect(small.text.length).toBeLessThan(1100);
  expect(small.text).toMatch(
    /… \d+ more lines, under "Chapter \d+"(?:, "[^"]+")* and \d+ more headings: find\("words"\), or snapshot\(\{ within: "<reference>" \}\)\./,
  );
  // A part asked for by a reference the page has drawn again since: said to be gone, not given as nothing.
  const table = refIn(chapter.text, /- table/);
  await inPage(
    '(() => { const el = document.querySelector("table"); el.replaceWith(el.cloneNode(true)); })()',
  );
  expect((await browser.claude('snapshot', { within: table })).text).toContain(
    `${table} is from an earlier state of the page and is not on it any more: the page drew that part again.`,
  );
  // Only what can be acted on; and where links go, when asked.
  await browser.claude('open', { url: `${site.origin}/form` });
  const controls = await browser.claude('snapshot', { interactive: true });
  expect(controls.text).toContain('- button "Send order"');
  await browser.claude('open', { url: `${site.origin}/` });
  expect((await browser.claude('snapshot')).text).toMatch(/\[Go on\]\(e\d+\)/);
  expect((await browser.claude('snapshot', { urls: true })).text).toMatch(
    /\[Go on\]\(e\d+ -> \/next\)/,
  );
  expect((await browser.claude('snapshot', { within: '#nope' })).text).toMatch(
    /Nothing on the page matches "#nope"/,
  );
});

test('a reference to a part the page drew again, or into a frame it replaced, is said to be from before wherever it is used', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/preview` });
  const frame = refIn(opened.text, /- frame "Preview"/);
  const button = refIn(opened.text, /button "Again"/);
  const heading = refIn(opened.text, /heading "Output"/);
  expect((await browser.run(`return await text('${frame}');`)).text).toContain('Run 0');
  // The page's Run puts a new frame in the old one's place.
  await browser.run(`await click('#run');`);
  const stale = (ref: string) =>
    `${ref} is from an earlier state of the page and is not on it any more: the page drew that part again. Take a new snapshot, or find("words"), for its reference now.`;
  for (const ref of [frame, button, heading]) {
    for (const code of [
      `return await text('${ref}');`,
      `return await html('${ref}');`,
      `await click('${ref}');`,
      `await wait('${ref}');`,
    ]) {
      const result = await browser.run(code);
      expect(result.error, code).toBe(true);
      expect(result.text, code).toContain(stale(ref));
    }
    for (const [tool, args] of [
      ['screenshot', { target: ref }],
      ['snapshot', { within: ref }],
      ['find', { text: 'Run', within: ref }],
    ] as const) {
      const result = await browser.claude(tool, args);
      expect(result.error, tool).toBe(true);
      expect(result.text, tool).toContain(stale(ref));
    }
  }
  // Read anew, the new frame has a reference of its own.
  const again = await browser.claude('snapshot');
  const now = refIn(again.text, /- frame "Preview"/);
  expect((await browser.run(`return await text('${now}');`)).text).toContain('Run 1');
  // On another page, a reference from the one before says the page changed.
  await browser.run(`await goto(${JSON.stringify(`${site.origin}/next`)});`);
  expect((await browser.run(`return await text('${now}');`)).text).toContain(
    `${now} is from an earlier state of the page and is not on it any more: the page changed. Take a new snapshot`,
  );
});

test('a result says what the code asked for, and no more: what changed, only when nothing was said', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  // Code that says nothing is told what its steps changed.
  const changed = await browser.run(`await click('#plain');`);
  expect(changed.text).toMatch(/^What changed on the page \(\+ new, ~ changed, - gone\):/);
  expect(changed.text).toMatch(/~ .*clickable \[e\d+\]: plain clicked/);
  expect(changed.text).not.toContain('Hover me');
  // Nothing changed.
  expect((await browser.run(`await hover('#canvas');`)).text).toMatch(
    /^The page reads the same as before\./,
  );
  // Code that returns or logs is given that alone.
  const said = await browser.run(`await click('#edit', { count: 2 }); return 'done';`);
  expect(said.text).toBe('done');
  const logged = await browser.run(`await hover('#hover'); console.log('seen', { a: 1 });`);
  expect(logged.text).toBe('seen {"a":1}');
  // A new page is given as it is, though the code looked at the one before.
  const moved = await browser.run(
    `await snapshot(); await goto(${JSON.stringify(`${site.origin}/next`)});`,
  );
  expect(moved.text).toMatch(/^Page: Site Tools\nURL: .*\/next\n- heading "Next page of Tools"/);
  // What was logged before a failure is kept, and the line that failed named.
  const failed = await browser.run(
    `console.log('step one');\nawait click('#nope', { timeout: 300 });`,
  );
  expect(failed.error).toBe(true);
  expect(failed.text).toMatch(
    /^step one\n\nError \(line 2, column \d+\): Nothing on the page matches "#nope"/,
  );
  expect((await browser.run(`await (`)).error).toBe(true);
  // An error of the code's own brings nothing of the page, though a step before it changed the page.
  await browser.claude('open', { url: `${site.origin}/widgets` });
  const own = await browser.run(`await click('#edit', { count: 2 });\nnull.x;`);
  expect(own.error).toBe(true);
  expect(own.text).toMatch(
    /^Error \(line 2, column \d+\): Cannot read properties of null \(reading 'x'\)\n\(Nothing the code had worked out was kept[^)]*\)$/,
  );
  // An error about the page brings what the steps before it changed, and no more.
  await browser.claude('open', { url: `${site.origin}/widgets` });
  const after = await browser.run(
    `await click('#plain');\nawait click('#nope', { timeout: 300 });`,
  );
  expect(after.text).toMatch(
    /Nothing on the page matches "#nope"[^]*\n\nWhat changed on the page \(\+ new, ~ changed, - gone\):\n.*plain clicked/,
  );
  expect(after.text).not.toContain('Hover me');
  // On another document by then: where the page is, and nothing of it for an error of the code's own.
  const away = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/long`)});\nundefined.click();`,
  );
  expect(away.text).toMatch(
    /^Error \(line 2, column \d+\): Cannot read properties of undefined \(reading 'click'\)\n[^]*\n\nNow at: \S+\/long$/,
  );
  expect(away.text).not.toContain('Chapter');
  await browser.claude('open', { url: `${site.origin}/widgets` });
  // What is kept from one call to the next.
  await browser.run(`state.count = (state.count ?? 0) + 1;`);
  expect((await browser.run(`state.count += 1; return state.count;`)).text).toBe('2');
});

test('timed-out browser code reports the last helper and cannot act afterwards', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  // Code that does not end is given up, and the next call goes on.
  const stuck = await browser.run(`await new Promise(() => {});`, { timeout: 1 });
  expect(stuck.text).toMatch(
    /The code did not finish within 1s and was given up: its helpers .* do nothing from now on/,
  );
  expect((await browser.run(`return 1 + 1;`)).text).toBe('2');
  // What it had done to the page by then comes with it.
  await browser.claude('open', { url: `${site.origin}/widgets` });
  const late = await browser.run(`await click('#plain'); await new Promise(() => {});`, {
    timeout: 3,
  });
  expect(late.error).toBe(true);
  expect(late.text).toMatch(
    /The code did not finish within 3s[^]*\n\nWhat changed on the page \(\+ new, ~ changed, - gone\):\n.*plain clicked/,
  );
  // Where it was when the time ran out: the helper under way and its line; out of the helpers, the last to end.
  const during = await browser.run(
    `await click('#edit', { count: 2 });\n\nawait wait(() => false, { timeout: 60000 });`,
    { timeout: 2 },
  );
  expect(during.text).toContain(
    'The code did not finish within 2s and was given up during wait(…) at line 3: its helpers',
  );
  const outside = await browser.run(`await hover('#hover');\nawait new Promise(() => {});`, {
    timeout: 2,
  });
  expect(outside.text).toContain(
    `The code did not finish within 2s and was given up outside the helpers (the code's own work or a call of page.*; the last helper to end was hover("#hover") at line 1): its helpers`,
  );
  // A step still looking when its run is given up does not act after it: what comes later is not clicked.
  await browser.run(
    `await page.evaluate(() => setTimeout(() => { const late = document.createElement('button'); late.id = 'late'; late.textContent = 'Finish late'; late.onclick = () => { late.dataset.hit = 'clicked'; }; document.body.append(late); }, 3000));
     await click('text/Finish late', { timeout: 60000 });`,
    { timeout: 2 },
  );
  await new Promise((done) => setTimeout(done, 3000));
  expect(
    await inPage(
      `(document.getElementById('late') ?? { dataset: { hit: 'absent' } }).dataset.hit ?? 'left'`,
    ),
  ).toBe('left');
  // No way out of the page's business from here by a request of the program's own.
  expect(
    (await browser.run(`return typeof fetch + ' ' + typeof require + ' ' + typeof process;`)).text,
  ).toBe('undefined undefined undefined');
});

test('what changed is what the steps of this run changed; on another document, the page is given', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  // A step whose result was a value: what it changed is not laid at the next run's door.
  expect((await browser.run(`await click('#plain'); return 'one';`)).text).toBe('one');
  const second = await browser.run(`await click('#edit', { count: 2 });`);
  expect(second.text).toMatch(/^What changed on the page/);
  expect(second.text).toContain('editing');
  expect(second.text).not.toContain('plain clicked');
  // The same for what the code does to the page itself, without the helpers.
  expect((await browser.run(`await click('#menu', { button: 'right' }); return 'two';`)).text).toBe(
    'two',
  );
  const own = await browser.run(
    `await page.$eval('#edit', (el) => { el.textContent = 'set by the code'; });`,
  );
  expect(own.text).toMatch(/^What changed on the page/);
  expect(own.text).toContain('set by the code');
  expect(own.text).not.toContain('context menu opened');
  // Another place in the same page is the same page.
  const place = await browser.run(`await click('#all-link');`);
  expect(place.text).toMatch(/^The page reads the same as before\./);
  // Failed after going to another page: that page is given, not a comparison with the one left.
  const failed = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/next`)});\nawait click('#nope', { timeout: 300 });`,
  );
  expect(failed.error).toBe(true);
  expect(failed.text).toMatch(
    /Error \(line 2, column \d+\): Nothing on the page matches "#nope"[\s\S]*\nPage: Site Tools\nURL: \S+\/next\n- heading "Next page of Tools"/,
  );
  // The same address loaded anew is another document, with references of its own: given whole.
  const anew = await browser.run(`await goto(page.url());`);
  expect(anew.text).toMatch(/^Page: Site Tools\nURL: \S+\/next\n- heading "Next page of Tools"/);
  // Of a long page, after an error, only its start.
  const long = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/long`)});\nawait click('#nope', { timeout: 300 });`,
  );
  expect(long.text).toMatch(/\nPage: Site Tools\nURL: \S+\/long\n- heading "Handbook"/);
  expect(long.text).toMatch(/… \d+ more lines, under "Chapter/);
  expect(long.text.length).toBeLessThan(1900);
});

test('pictures: of the page in its own pixels, of one element, from code', async () => {
  await browser.claude('open', { url: `${site.origin}/widgets` });
  const whole = await browser.claude('screenshot');
  expect(whole.pictures).toBe(1);
  expect(whole.text).toMatch(/\d+×\d+, page pixels/);
  const part = await browser.claude('screenshot', { target: '#columns' });
  expect(part.pictures).toBe(1);
  // An element too is in the page's pixels, however dense the screen: a place in it is a place in the element.
  expect(part.text).toContain('the element only, in page pixels');
  const fromCode = await browser.run(`return await screenshot({ fullPage: true });`);
  expect(fromCode.pictures).toBe(1);
  expect(fromCode.text).toMatch(/\(screenshot attached: \d+×\d+, the whole page, in page pixels\)/);
  // A page taller than a picture is kept: its top, said to be only that.
  const tall = await browser.run(
    `await page.evaluate(() => { document.body.style.height = '20000px'; }); return await screenshot({ fullPage: true });`,
  );
  expect(tall.text).toMatch(/the top \d+ of the page's \d+ pixels of height/);
  expect(tall.text).not.toContain('the whole page');
});

test('a page as documents write them: merged cells, a sorted column, code read exactly, a time said in words', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/reading` });
  // The cells that reach over rows are read from the page: the rank of the row above is said again.
  expect(opened.text).toContain('  - row: 8 | 530 | 1,740 | Tianjin');
  // Code is a line with its own lines kept apart, and a reference to read it exactly by.
  expect(opened.text).toMatch(/- code \[e\d+\]: def run\(\): ⏎ if ready: ⏎ go\(\) ⏎ run\(\)/);
  expect(opened.text).toMatch(/- code \[e\d+\]: steps: ⏎ - build ⏎ - test/);
  const plain = refIn(opened.text, /- code \[e\d+\]: def run/);
  const shadowed = refIn(opened.text, /- code \[e\d+\]: steps:/);
  const exact = await browser.run(`return [await text('${plain}'), await text('${shadowed}')];`);
  expect(returned(exact)).toEqual([
    'def run():\n    if ready:\n        go()\n\nrun()',
    'steps:\n  - build\n  - test',
  ]);
  expect(opened.text).toContain('Posted last week (2026-11-30T08:15:00Z).');
  // What was found is under its heading.
  const found = await browser.claude('find', { text: 'if ready', context: 0 });
  expect(found.text).toMatch(
    /- heading "Install" \[e\d+\] \[level=2\]\n(.*\n)?\s*- code \[e\d+\]: def run/,
  );
  // As much of a page as is asked for.
  const little = await browser.claude('snapshot', { limit: 300 });
  expect(little.text.length).toBeLessThan(700);
  expect(little.text).toMatch(/… \d+ more lines, under "Install": find\("words"\)/);
  expect(
    (await browser.claude('open', { url: `${site.origin}/long`, limit: 1000 })).text.length,
  ).toBeLessThan(2200);
});

test('an icon made to be clicked is called what its title says, and the row it is in stays one line', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/icons` });
  expect(opened.text).toMatch(
    /- row: Alpha \| \[Delete\]\(e\d+\) \[Edit\]\(e\d+\) \[more\]\(e\d+\)\n/,
  );
  expect(opened.text).toMatch(/- clickable "Refresh" \[e\d+\]/);
  // With only what can be acted on asked for, the row still says which row it is.
  const acted = await browser.claude('snapshot', { interactive: true });
  expect(acted.text).toMatch(/- row: Alpha \| \[Delete\]\(e\d+\)/);
  const del = /\[Delete\]\((e\d+)\)/.exec(opened.text)![1];
  const refresh = refIn(opened.text, /- clickable "Refresh"/);
  // Words with a reference, at one end of a line whose middle is a link: the reference is the words' element.
  const older = /\[Older\]\((e\d+)\)/.exec(opened.text)![1];
  const did = await browser.run(
    `const out = [];
     for (const ref of ['${del}', '${refresh}', '${older}']) { await click(ref); out.push(await text('#did')); }
     out.push(await text('${older}'));
     return out;`,
  );
  expect(returned(did)).toEqual(['did del', 'did refresh', 'did Older', 'Older']);
});

test('a row whose cells are wrapped in a link or in something listened to is one line, clicked by the row', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/people` });
  expect(opened.text).toMatch(/- row: Name \| Age\n/);
  expect(opened.text).toMatch(/- row \[e\d+\]: Alice \| 30\n/);
  expect(opened.text).toMatch(/- row \[e\d+\]: Bob \| 41\n/);
  expect(opened.text).toMatch(/- row: Carol \| 52/);
  const bob = refIn(opened.text, /- row \[e\d+\]: Bob/);
  expect((await browser.run(`await click('${bob}'); return await text('#did');`)).text).toBe(
    'opened Bob',
  );
});

test('a field says the value it holds, where the page left aria-valuenow behind', async () => {
  await browser.claude('open', { url: `${site.origin}/values` });
  const read = await browser.run(
    `await fill('#qty', '12');
     await click('#up');
     await click('#preset');
     return 'set';`,
  );
  expect(read.text.split('\n\n')[0]).toBe('set');
  expect(await inPage(`[qty.value, qty.getAttribute('aria-valuenow'), budget.value]`)).toEqual([
    '13',
    '12',
    '4000',
  ]);
  const now = await browser.claude('snapshot');
  expect(now.text).toMatch(/- spinbutton "Quantity" \[e\d+\][^\n]* value="13"/);
  expect(now.text).toMatch(/- slider "Budget" \[e\d+\][^\n]* value="4000"/);
});

test('a part read by itself: one not shown now says so; a line longer than the limit is cut, not left out', async () => {
  await browser.claude('open', { url: `${site.origin}/account` });
  await browser.run(`await click('#menu-button');`);
  const open = await browser.claude('snapshot');
  const menu = refIn(open.text, /- navigation "Your account"/);
  await browser.run(`await click('#menu-button');`);
  const closed = await browser.claude('snapshot', { within: menu });
  expect(closed.text).toContain(
    `(${menu} is on the page but not shown now (hidden, or closed), so there is nothing of it to read.)`,
  );
  const bySelector = await browser.claude('snapshot', { within: '#account-menu' });
  expect(bySelector.text).toContain('(#account-menu is on the page but not shown now');
  // A section whose paragraph is longer than the limit, and the paragraph by itself.
  const terms = refIn(open.text, /- heading "Terms"/);
  const section = await browser.claude('snapshot', { within: terms, limit: 400 });
  expect(section.text).toMatch(
    /- heading "Terms" \[e\d+\] \[level=2\]\n- paragraph: By using this service .+ \(\+\d+ characters: find reads them\)$/,
  );
  const paragraph = await browser.claude('snapshot', { within: '#terms', limit: 400 });
  expect(paragraph.text).toMatch(
    /\n- paragraph: By using this service .+ \(\+\d+ characters: find reads them\)$/,
  );
});

test('a link or button drawn by an icon font is called by its name, or by its icon’s class', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/glyphs` });
  expect(opened.text).toMatch(/- text: \[Zoom in\]\(e\d+\) \[Zoom out\]\(e\d+\)\n/);
  expect(opened.text).toMatch(/- button "Show my location" \[e\d+\]\n/);
  expect(opened.text).toMatch(/- button \(unnamed: \.icon-close\) \[e\d+\]/);
  expect(opened.text).toMatch(/- paragraph: \[Next page\]\(e\d+\)/);
  expect(opened.text).not.toMatch(/[-]/);
  const out = /\[Zoom out\]\((e\d+)\)/.exec(opened.text)![1];
  const clicked = await browser.run(`await click('${out}'); return await text('#did');`);
  expect(clicked.text.split('\n\n')[0]).toBe('out');
});

test('a page built as an application: layers made to be clicked around one thing are that thing, and each reference left clicks it', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/console` });
  // How the layers are laid out is the unit test's; here each reference left is clicked on the live page.
  const refs = {
    monitor: refIn(opened.text, /\[Monitor\]/),
    firms: refIn(opened.text, /\[Firms\]/),
    sites: refIn(opened.text, /clickable .*: Sites 6/),
    home: refIn(opened.text, /clickable .*Home, welcome back/),
    load: refIn(opened.text, /^ {2}- clickable \[e\d+\]$/),
    open: refIn(opened.text, /button "Open"/),
  };
  const search = refIn(opened.text, /textbox "Company or function"/);
  const clicked = await browser.run(
    `const out = {};
     for (const [what, ref] of Object.entries(${JSON.stringify(refs)})) { await click(ref); out[what] = await text('#did'); }
     await click('${search}');
     out.search = await page.evaluate(() => document.activeElement.id);
     return out;`,
  );
  expect(returned(clicked)).toEqual({
    monitor: 'did monitor',
    firms: 'did firms',
    sites: 'did sites',
    home: 'did home',
    load: 'did load',
    open: 'did open',
    search: 'search',
  });
  // The card by its own reference, the line above its words.
  const card = /- clickable \[(e\d+)\]\n\s+- text: Quarterly report/.exec(opened.text)![1];
  expect((await browser.run(`await click('${card}'); return await text('#did');`)).text).toMatch(
    /^did card/,
  );
});

test('a page without headings is outlined by its parts, each read by its reference', async () => {
  await browser.claude('open', { url: `${site.origin}/console` });
  const outline = await browser.claude('snapshot', { outline: true });
  // Which parts, and how they are laid out, is the unit test's.
  expect(outline.text).toContain('The page has no headings, so these are its parts');
  const views = await browser.claude('snapshot', {
    within: refIn(outline.text, /tablist "Views"/),
  });
  expect(views.text).toMatch(/- tab "Overview" \[e\d+\] \[selected\]\n\s*- tab "Details"/);
  expect(views.text).not.toContain('Holdings');
  // A page with headings keeps its table of contents.
  await browser.claude('open', { url: `${site.origin}/reading` });
  const contents = await browser.claude('snapshot', { outline: true });
  expect(contents.text).toMatch(/- "Reading" \[e\d+\]\n {2}- "Install" \[e\d+\]$/);
  expect(contents.text).not.toContain('these are its parts');
});

test('a PDF is said at once to be one, is seen in a picture, and is had as a file', async () => {
  const started = Date.now();
  const opened = await browser.claude('open', { url: `${site.origin}/doc.pdf` });
  expect(opened.text).toMatch(
    /URL: \S+\/doc\.pdf\nThis address is a PDF file, shown in the browser's own viewer: its words cannot be read as text here/,
  );
  expect(Date.now() - started).toBeLessThan(15_000);
  expect((await browser.claude('snapshot')).text).toContain('This address is a PDF file');
  // The cheap way to a page says so too; and a page of the file is gone to by its address.
  const again = await browser.run(
    `await goto(${JSON.stringify(`${site.origin}/doc.pdf`)}); await goto(${JSON.stringify(`${site.origin}/doc.pdf#page=1`)}); return (await find('Hello')).includes('This address is a PDF file') ? 'find says it is a PDF' : 'find does not say';`,
  );
  expect(again.text).toMatch(/goto: this address is a PDF file, shown in the viewer/);
  expect(again.text.match(/goto: this address is a PDF/g)).toHaveLength(1);
  expect(again.text).toContain('find says it is a PDF');
  // The viewer is drawn for Claude as for the user, and scrolled by the same helper as a page.
  const seen = await browser.run(`await scroll(200); return await screenshot();`);
  expect(seen.pictures).toBe(1);
  // The file itself, where downloads go.
  const had = await browser.run(`return await download();`);
  expect(had.text).toContain(`Downloaded doc.pdf to ${resolve(downloads, 'doc.pdf')}`);
  expect(readFileSync(resolve(downloads, 'doc.pdf'), 'utf8')).toMatch(/^%PDF-1\.4/);
  // Another address, and one that is not there.
  const other = await browser.run(
    `return [await download(${JSON.stringify(`${site.origin}/file.txt`)}), await download(${JSON.stringify(`${site.origin}/nothing-there`)})];`,
  );
  expect(returned<string[]>(other)[0]).toContain(
    `Downloaded file.txt to ${resolve(downloads, 'file.txt')}`,
  );
  expect(returned<string[]>(other)[1]).toMatch(/did not finish|has not ended/);
});

test('several elements that fit alike: a step that acts names them, says where each is, and is told which', async () => {
  const opened = await browser.claude('open', { url: `${site.origin}/demos` });
  const picked = `await text('#picked')`;
  // Four menus say "Zhejiang": nothing is clicked, and each is named with where it is.
  const many = await browser.run(`await click('text/Zhejiang');`);
  expect(many.error).toBe(true);
  expect(many.text.replace(/\be\d+\b/g, 'e#').replace(/column \d+/, 'column #')).toBe(
    [
      'Error (line 1, column #): click("text/Zhejiang"): 4 elements match "text/Zhejiang" equally well, and which is meant is not clear:',
      '- e# <li.item> "Zhejiang" — under "Basic", in view',
      '- e# <li.item> "Zhejiang" — under "Default value", in view',
      '- e# <li.item> "Zhejiang" — under "Sizes", in view',
      '- e# <li.item> "Zhejiang" — under "Panel", below the view',
      `Use the reference of the one meant, or say where it is with { within: "<reference or selector>" } as the step's last argument (a heading's reference means its section).`,
      '(Nothing the code had worked out was kept: console.log what matters as you go, and it is returned even when a later line fails.)',
    ].join('\n'),
  );
  expect(await inPage(`document.getElementById('picked').textContent`)).toBe('none');
  // Said where: inside an element; in the section of a heading, though the heading is beside its demo.
  const heading = refIn(opened.text, /heading "Default value"/);
  const where = await browser.run(
    `const out = [];
     await click('text/Zhejiang', { within: '#sizes' }); out.push(${picked});
     await click('text/Zhejiang', { within: '${heading}' }); out.push(${picked});
     // A handle is the element itself.
     await click((await page.$$('li.item'))[4]); out.push(${picked});
     // One match is just clicked.
     await click('text/Jiangsu'); out.push(${picked});
     return out;`,
  );
  expect(returned(where)).toEqual([
    'sizes:Zhejiang',
    'default:Zhejiang',
    'panel:Zhejiang',
    'basic:Jiangsu',
  ]);
  expect(where.text).not.toContain('alike');
  // A step that reads takes the first, and says which it took.
  const read = await browser.run(`return await text('text/Zhejiang');`);
  expect(read.text.replace(/\be\d+\b/g, 'e#')).toContain(
    'Zhejiang\n\nNote: "text/Zhejiang" matched 4 elements alike, and the first was taken: e# <li.item> "Zhejiang" — under "Basic", in view. Where that may be the wrong one, use its reference from a snapshot, or say where with { within }.',
  );
  // Nothing in the part said.
  const none = await browser.run(
    `await click('text/Jiangsu', { within: '#panel', timeout: 300 });`,
  );
  expect(none.text).toContain(
    'Nothing within "#panel" matches "text/Jiangsu" (looked for 0.3s). Take a snapshot({ within: "#panel" }) to see what is there.',
  );
  // A part that is itself one of several is named as a target is.
  const parts = await browser.run(`await click('text/Zhejiang', { within: '.demo' });`);
  expect(parts.text).toContain(
    'click("text/Zhejiang"), within ".demo": 4 elements match ".demo" equally well',
  );
  // Where the step takes what it is given before its options (select's options, upload's files), { within }
  // comes after them, as its last argument.
  const sizes = await browser.run(`await select('aria/Size', 'Large');`);
  expect(sizes.text).toContain('select("aria/Size"): 2 elements match "aria/Size" equally well');
  const chosen = await browser.run(
    `await select('aria/Size', 'Large', { within: '#sizes' });
     return await page.$$eval('select', (all) => all.map((one) => one.value));`,
  );
  expect(returned(chosen)).toEqual(['Small', 'Large']);
  // The one meant is found, and is no file input: nothing is uploaded.
  expect(
    (await browser.run(`await upload('aria/Notes', 'C:/nothing.txt', { within: '#sizes' });`)).text,
  ).toContain('upload("aria/Notes"): that is a text, not a file input.');
});

test('what lies over an element is said for what it is, with the way to read it', async () => {
  // A banner with a close button: named, read as the message says, closed, and the click goes through.
  await browser.claude('open', { url: `${site.origin}/covered` });
  const banner = await browser.run(`await click('#order', { timeout: 600 });`);
  expect(banner.error).toBe(true);
  expect(banner.text).toContain(
    `click("#order"), which matched <button#order> ("Order"): the element is covered by <div#mask> (reading "Get our news Close", over 100% of the view), which would take the click. Read it with snapshot({ within: "#mask" }) to see what it is and how it closes; if what it asks is the user's to answer (signing in, consent), handoff.`,
  );
  expect(banner.text).not.toContain('force');
  const closed = await browser.run(
    `const seen = await snapshot({ within: '#mask' });
     await click('#close'); await click('#order');
     return [seen.includes('button "Close"'), await text('#order')];`,
  );
  expect(returned(closed)).toEqual([true, 'ordered']);
  // A pop-over the page opened by itself, nested in its header bar and hanging below it: the pop-over is what
  // lies over the tab, not the bar it hangs from.
  await browser.claude('open', { url: `${site.origin}/popover` });
  const popover = await browser.run(`await click('#music', { timeout: 600 });`);
  expect(popover.text).toMatch(
    /the element is covered by <div\.popover> \[(e\d+)\] \(reading "After signing in you can: keep your history Later", over \d+% of the view\), which would take the click\. Read it with snapshot\(\{ within: "\1" \}\)/,
  );
  expect(popover.text).not.toContain('<div#header>');
  // Forced, the click is made at the tab's point all the same: the pop-over over it takes it, as it would a
  // person's click there.
  const forced = await browser.run(
    `await click('#music', { force: true });
     return [await text('#music'), await page.$eval('.popover', (el) => el.dataset.clicked ?? '')];`,
  );
  expect(forced.error).toBe(false);
  expect(returned(forced)).toEqual(['Music', 'yes']);
  const reached = await browser.run(
    `await click('#later'); await click('#music', { force: true }); return await text('#music');`,
  );
  expect(reached.text).toBe('music chosen');
  // A sign-in frame from another site: its title, its site, its reference.
  const other = await startSite('Login', 'localhost');
  await browser.user('setSite', other.origin, 'allow');
  try {
    const opened = await browser.claude('open', {
      url: `${site.origin}/covered?by=frame&to=${encodeURIComponent(`${other.origin}/next`)}`,
    });
    const frame = refIn(opened.text, /- frame "Sign in"/);
    const framed = await browser.run(`await click('#order', { timeout: 600 });`);
    expect(framed.text).toContain(
      `the element is covered by <iframe#loginframe> [${frame}] (frame "Sign in", from ${new URL(other.origin).host}, over 100% of the view), which would take the click. Read it with snapshot({ within: "${frame}" }) to see what it is and how it closes; if what it asks is the user's to answer (signing in, consent), handoff.`,
    );
  } finally {
    await other.close();
  }
});

test('a field that does not take what is written says so; one that writes it its own way does not', async () => {
  await browser.claude('open', { url: `${site.origin}/fields` });
  const station = await browser.run(`await fill('#station', 'Beijing');`);
  expect(station.error).toBe(true);
  expect(station.text).toContain(
    'fill("#station"): the field is still empty after "Beijing" was written into it. It does not take text written this way: click it, type() the words, then pick from what it offers.',
  );
  // As the message says: keys are taken.
  expect(
    (
      await browser.run(
        `await click('#station'); await type('Bei'); return await text('#station');`,
      )
    ).text,
  ).toBe('Bei');
  expect((await browser.run(`await fill('#kept', 'new');`)).text).toContain(
    'fill("#kept"): the field still reads "old" after "new" was written into it.',
  );
  // Written its own way: taken, and what it reads said.
  const phone = await browser.run(`return await fill('#phone', '5551234');`);
  expect(phone.error).toBe(false);
  expect(phone.text).toBe(
    'fill("#phone"): the field now reads "555-1234", not "5551234".\n\n555-1234',
  );
});

test('an editor is written whole, as a paste, and read back as a field is', async () => {
  await browser.claude('open', { url: `${site.origin}/editor` });
  const code = 'function add(a, b) {\n  if (a) {\n    return [a, b];\n  }\n}';
  const now = `await page.evaluate(() => editors.code.text)`;
  // By the editor, by a line of it, by the input it keeps out of sight: the text is its own, not indented
  // again or given brackets as typing would be. How it reads, gutter and all, is said.
  const written = await browser.run(
    `const out = [];
     await fill('#code', ${JSON.stringify(code)}); out.push(${now});
     await fill('#code .lines div:first-child', 'x = 1'); out.push(${now});
     await fill('#code textarea', ${JSON.stringify(code)}); out.push(${now});
     return out;`,
  );
  expect(written.error).toBe(false);
  const [said, value] = written.text.split('\n\n');
  expect(JSON.parse(value)).toEqual([code, 'x = 1', code]);
  expect(said).toContain(
    'fill("#code"): the editor now reads "1\\n2\\n3\\n4\\n5\\nfunction add(a, b)',
  );
  // One that rewrites what it is given: written, and said as it now reads.
  const mangled = await browser.run(
    `await fill('#mangled', 'if (a) {\\n  go();\\n}'); return await page.evaluate(() => editors.mangled.text);`,
  );
  expect(mangled.error).toBe(false);
  expect(mangled.text).toContain('fill("#mangled"): the editor now reads');
  expect(mangled.text.split('\n\n').at(-1)).toBe('if (a) {}\n    go();\n  }');
  // What holds two editors is not guessed at.
  expect((await browser.run(`await fill('main', 'x');`)).text).toContain(
    'fill("main"): it holds 2 editors.',
  );
  // Rich-text editors, written in place. One whose select-all key selects the paragraph first, and which
  // follows the page's selection only as it changes: all of it is replaced, and emptied.
  await browser.claude('open', { url: `${site.origin}/rich` });
  const blocks = await browser.run(
    `const out = [];
     for (const text of ['Hello there\\nSecond line', 'Once more', '']) { await fill('#blocks', text); out.push(await page.evaluate(() => paragraphs)); }
     return out;`,
  );
  expect(blocks.error).toBe(false);
  expect(JSON.parse(blocks.text.split('\n\n').at(-1)!)).toEqual([
    ['Hello there', 'Second line'],
    ['Once more'],
    [''],
  ]);
  // One that makes emphasis and lists of what it is given: written, and said as it now reads.
  const marked = await browser.run(
    `await fill('#marks', 'Intro with *stars*\\n- one\\n1. two'); return await page.evaluate(() => document.getElementById('marks').innerHTML);`,
  );
  expect(marked.error).toBe(false);
  expect(marked.text).toContain('fill("#marks"): the editor now reads "Intro with stars');
  expect(marked.text.split('\n\n').at(-1)).toBe(
    '<p>Intro with <em>stars</em></p><ul><li>one</li></ul><ol><li>two</li></ol>',
  );
  // One that takes only keys: the writing did not take, which is an error; and keys do.
  const keys = await browser.run(`await fill('#keys', 'New words');`);
  expect(keys.error).toBe(true);
  expect(keys.text).toContain('fill("#keys"): the editor still reads "Old text"');
  expect(
    (
      await browser.run(
        `await click('#keys'); await press('Control+A'); await type('New words'); return await text('#keys');`,
      )
    ).text,
  ).toBe('New words');
  // A contenteditable and nothing more.
  expect(
    returned(
      await browser.run(`return [await fill('#plain', 'One\\nTwo'), await text('#plain')];`),
    ),
  ).toEqual(['One\nTwo', 'One\nTwo']);
});

test('what code works out that is too large to return is saved where downloads go', async () => {
  await browser.claude('open', { url: `${site.origin}/` });
  const saved = await browser.run(
    `const one = await save('table.json', { rows: [1, 2, 3] });
     const two = await save('../../escape.txt', 'kept inside');
     const three = await save('bytes.bin', new Uint8Array([1, 2, 3]));
     return [one, two, three];`,
  );
  const [one, two, three] = returned<string[]>(saved);
  expect(one).toContain(resolve(downloads, 'table.json'));
  expect(JSON.parse(readFileSync(resolve(downloads, 'table.json'), 'utf8'))).toEqual({
    rows: [1, 2, 3],
  });
  // A name is a name: not a way to another folder.
  expect(two).toContain(resolve(downloads, 'escape.txt'));
  expect(existsSync(resolve(downloads, '..', '..', 'escape.txt'))).toBe(false);
  expect(three).toContain('(3 bytes)');
  // Under the same setting as downloads.
  await browser.user('settings', { agentDownloads: 'block' });
  const refused = await browser.run(`return await save('more.json', {});`);
  expect(refused.text).toMatch(/more\.json was not saved: downloads by Claude are turned off/);
  expect(existsSync(resolve(downloads, 'more.json'))).toBe(false);
  await browser.user('settings', { agentDownloads: 'allow' });
});

import { expect, _electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { closeAtWork, connectionArgs, signInWindow } from './helpers.ts';

// What the tests of the built-in browser share: web sites on this computer that note every request made of
// them (so that "nothing was asked of the site" can be seen), the program started and signed in, and the two
// hands on the browser: Claude's, by the MCP server the program serves, and the user's, by what the panel calls.

export type Hit = { method: string; path: string; cookie: string; body: string };
export type Site = {
  name: string;
  origin: string;
  hits: Hit[];
  // The requests for `path` (its beginning) so far.
  asked: (path: string) => Hit[];
  close: () => Promise<void>;
};

// A value written into a script as a literal, a page's <script> included: JSON, with <, > and / and the two
// characters JavaScript takes for line ends written as escapes.
export const literal = (value: unknown) =>
  JSON.stringify(value).replace(
    /[<>/\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

const page = (name: string, body: string, head = '') =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>Site ${name}</title>${head}<body>${body}</body></html>`;

// A site called `name` on `host` (127.0.0.1 or localhost: two hosts keep two sets of cookies).
export async function startSite(name: string, host = '127.0.0.1'): Promise<Site> {
  const hits: Hit[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://site');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    hits.push({
      method: req.method ?? 'GET',
      path: url.pathname + url.search,
      cookie: req.headers.cookie ?? '',
      body,
    });
    const send = (
      status: number,
      type: string,
      text: string,
      headers: http.OutgoingHttpHeaders = {},
    ) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
      res.end(text);
    };
    const html = (text: string, headers: http.OutgoingHttpHeaders = {}) =>
      send(200, 'text/html; charset=utf-8', text, headers);
    const to = url.searchParams.get('to') ?? '';
    switch (url.pathname) {
      case '/':
        return html(
          page(
            name,
            `<h1>Home of ${name}</h1>
             <p>Secret of ${name}: <b id="secret">${name}-page-secret</b></p>
             <p><a id="away" href="${to || '/next'}">Go on</a> <a id="pop" target="_blank" href="${to || '/next'}">New tab</a></p>
             <p><label>Note <input id="note" name="note"></label> <button id="set" onclick="document.getElementById('out').textContent = 'set: ' + document.getElementById('note').value">Set</button> <span id="out"></span></p>
             <p><label>File <input id="file" type="file"></label></p>
             <div id="drop" style="width:160px;height:60px;border:1px dashed #888" ondragover="event.preventDefault()" ondrop="event.preventDefault(); this.dataset.files = [...event.dataTransfer.files].map((file) => file.name).join()">Drop here</div>
             <p><a id="download" href="/file.txt">Download</a> <a id="blob" href="#" onclick="event.preventDefault(); const a = document.createElement('a'); a.href = window.URL.createObjectURL(new Blob(['made in the page'])); a.download = 'blob.txt'; a.click()">Blob</a></p>`,
          ),
        );
      case '/next':
        return html(page(name, `<h1>Next page of ${name}</h1>`));
      case '/login':
        return html(page(name, `<h1>Signed in to ${name}</h1>`), {
          'set-cookie': [
            `sid=${name}-cookie-secret; Path=/; HttpOnly`,
            // Sent with requests from other sites' pages as well.
            `track=${name}-cross-secret; Path=/; SameSite=None; Secure`,
          ],
        });
      case '/whoami':
        return send(
          200,
          'application/json',
          JSON.stringify({ site: name, cookie: req.headers.cookie ?? '' }),
        );
      case '/redirect':
        return send(302, 'text/plain', 'moved', { location: to });
      case '/leave':
        return html(
          page(
            name,
            `<h1>Leaving ${name}</h1><script>setTimeout(() => { location.href = ${literal(to)} }, 200)</script>`,
          ),
        );
      case '/embed':
        return html(
          page(
            name,
            `<h1>${name} with a picture from elsewhere</h1><img id="pixel" src="${to}" alt="pixel">`,
          ),
        );
      case '/pixel':
        return send(200, 'image/gif', 'GIF89a', {
          'set-cookie': `seen=${name}-set-secret; Path=/; SameSite=None; Secure`,
        });
      case '/storage':
        return html(
          page(
            name,
            `<h1>Storage of ${name}</h1><script>localStorage.setItem('kept', '${name}-storage-secret')</script>`,
          ),
        );
      case '/file.txt':
        return send(200, 'text/plain', `file of ${name}`, {
          'content-disposition': 'attachment; filename="file.txt"',
        });
      // A download that takes about three seconds.
      case '/big.bin':
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="big.bin"',
          'content-length': String(3_000_000),
        });
        for (let part = 0; part < 30 && !res.destroyed; part += 1) {
          res.write(Buffer.alloc(100_000));
          await new Promise((done) => setTimeout(done, 100));
        }
        return void res.end();
      case '/ask':
        return html(
          page(
            name,
            `<h1>Asking</h1><button id="ask" onclick="document.title = confirm('Proceed?') ? 'yes' : 'no'">Ask</button>`,
          ),
        );
      // A page that asks to confirm leaving it once something has been typed, as an editor with changes not
      // saved does.
      case '/unsaved':
        return html(
          page(
            name,
            `<h1>Draft</h1><p><label>Draft <input id="draft"></label></p>
             <script>document.getElementById('draft').addEventListener('input', () => { onbeforeunload = (event) => { event.preventDefault(); event.returnValue = ''; }; });</script>`,
          ),
        );
      // A page that does not answer when it is left: its beforeunload runs on for seconds.
      case '/stuck-leaving':
        return html(
          page(
            name,
            `<h1>Stuck leaving</h1>
             <script>onbeforeunload = () => { const end = Date.now() + 4000; while (Date.now() < end); };</script>`,
          ),
        );
      case '/form':
        return html(
          page(
            name,
            `<h1>Order</h1>
             <form id="order" onsubmit="event.preventDefault(); fetch('/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(this))) }).then((r) => r.json()).then((j) => { document.getElementById('result').textContent = 'Order ' + j.number + ' received'; })">
               <p><label>Customer name <input name="customer"></label></p>
               <p><label>Controlled <input id="controlled" name="controlled" value="old"></label></p>
               <p><label>Comments <textarea name="comments"></textarea></label></p>
               <p><label>Size <select name="size"><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select></label></p>
               <p><label>Day <input type="date" name="day"></label> <label>Time <input type="time" name="time"></label> <label>Amount <input type="range" name="amount" min="0" max="10" step="0.5" value="1"></label></p>
               <p><input type="checkbox" id="gift" name="gift" style="position:absolute;opacity:0;width:0;height:0"><label for="gift" id="gift-label" style="cursor:pointer">Gift wrap</label></p>
               <p><label><input type="radio" name="pay" value="card"> Card</label> <label><input type="radio" name="pay" value="cash"> Cash</label></p>
               <p><label>Coupon <input name="coupon" id="coupon" disabled></label> <button type="button" id="unlock" onclick="setTimeout(() => { document.getElementById('coupon').disabled = false }, 500)">Have a coupon</button></p>
               <p><button id="send">Send order</button></p>
             </form>
             <p id="result" role="status"></p>
             <script>
               // A field a framework keeps: what is written to it without the events of typing is put back.
               const field = document.getElementById('controlled'); let kept = field.value;
               field.addEventListener('input', () => { kept = field.value; });
               setInterval(() => { if (field.value !== kept) field.value = kept; }, 20);
             </script>`,
          ),
        );
      case '/order':
        return send(200, 'application/json', JSON.stringify({ number: 7, got: body }));
      // A sign-in done in a window of its own, which tells the page that opened it and closes; a window the
      // page writes into; a form sent to a new tab.
      case '/signin':
        return html(
          page(
            name,
            `<h1>Sign in</h1>
             <p id="who">Not signed in</p>
             <p><button id="with" onclick="window.open('/provider', 'signin', 'width=480,height=600')">Sign in with Provider</button>
             <button id="receipt" onclick="const made = window.open('', '_blank'); made.document.write('<title>Receipt</title><h1>Receipt 42</h1>'); made.document.close(); document.getElementById('who').textContent = 'receipt written'">Receipt</button></p>
             <form method="post" action="/echo" target="_blank"><input name="q" value="sent along" aria-label="Words"><button id="post">Post to a new tab</button></form>
             <script>addEventListener('message', (event) => { if (event.origin === location.origin) document.getElementById('who').textContent = 'Signed in as ' + event.data.user; });</script>`,
          ),
        );
      case '/provider':
        return html(
          page(
            name,
            `<h1>Provider</h1>
             <p id="from"></p>
             <button id="approve" onclick="window.opener.postMessage({ user: 'ada' }, location.origin); window.close()">Approve</button>
             <script>document.getElementById('from').textContent = window.opener ? 'opened by ' + window.opener.location.pathname : 'no opener';</script>`,
          ),
        );
      // A page with frames in every state: one that loads, one whose page never arrives, one refused.
      case '/embeds':
        return html(
          page(
            name,
            `<h1>Embeds</h1>
             <iframe title="Good" src="/next" width="300" height="80"></iframe>
             <iframe title="Never" src="/hang" width="300" height="80"></iframe>
             <iframe title="Refused" src="http://127.0.0.1:9/" width="300" height="80"></iframe>
             <p id="after">After the frames</p>`,
          ),
        );
      case '/hang':
        // Never answered; ended with the server.
        return;
      // A page still loading: a script of a third party's that never comes (`?hang`) or comes late (`?late=ms`),
      // as a slow one keeps a page loading for seconds. The page is there to use all the while.
      case '/loading': {
        const late = url.searchParams.get('late');
        // From the site `to` names, as a third party's is: a step waits for what its own site is still sending.
        const script = url.searchParams.has('hang')
          ? `${to}/hang`
          : late
            ? `${to}/late.js?ms=${late}`
            : '';
        return html(
          page(
            name,
            `<h1>Loading</h1>
             <p><button id="press" style="margin:40px" onclick="this.dataset.times = +(this.dataset.times || 0) + 1; document.getElementById('said').textContent = 'pressed ' + this.dataset.times">Press</button> <span id="said"></span></p>`,
            script ? `<script async src="${script}"></script>` : '',
          ),
        );
      }
      case '/late.js':
        await new Promise((done) => setTimeout(done, Number(url.searchParams.get('ms')) || 0));
        return send(200, 'text/javascript', '');
      // Things made of plain elements: a part with a role given to it, choices that only listen for a click (no
      // pointer over them, nothing in their markup), words across links.
      case '/plain':
        return html(
          page(
            name,
            `<h1>Plain</h1>
             <div role="main"><p id="lead">Lead text</p>
               <p>The <a href="/next">maxlength</a> and <a href="/next">minlength</a> attributes</p></div>
             <div id="choices"></div>
             <p id="picked">nothing picked</p>
             <script>
               for (const country of ['United Arab Emirates', 'United Kingdom']) {
                 const choice = document.createElement('div');
                 choice.textContent = country;
                 choice.addEventListener('click', () => { document.getElementById('picked').textContent = 'picked ' + country; });
                 document.getElementById('choices').append(choice);
               }
             </script>`,
          ),
        );
      // A dialog over the page, as a consent notice or a sign-in box is.
      case '/dialog':
        return html(
          page(
            name,
            `<h1>Behind</h1>
             <p><button id="show" onclick="document.getElementById('notice').showModal()">Show notice</button>
                <button id="behind" onclick="this.textContent = 'reached'">Behind it</button></p>
             <dialog id="notice" aria-label="Your choices">
               <h2>It is your choice</h2>
               <p>We keep what you choose.</p><p>Partners may count visits.</p><p>You can change this later.</p>
               <p><label><input type="checkbox" id="count"> Count my visits</label></p>
               <button id="agree" onclick="document.getElementById('notice').close()">Agree</button>
             </dialog>`,
          ),
        );
      // A file the browser shows in a viewer of its own.
      case '/doc.pdf':
        return send(
          200,
          'application/pdf',
          [
            '%PDF-1.4',
            '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
            '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
            '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
            '4 0 obj<</Length 44>>stream',
            'BT /F1 24 Tf 40 100 Td (Hello PDF) Tj ET',
            'endstream endobj',
            '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
            'trailer<</Root 1 0 R/Size 6>>',
            '%%EOF',
          ].join('\n'),
        );
      // A frame from another site: a page of its own to the browser, in a process of its own.
      case '/across':
        return html(
          page(
            name,
            `<h1>Across</h1><iframe title="Elsewhere" src="${to}" width="300" height="120"></iframe>
             <p><a id="on" href="/next">On</a></p>`,
          ),
        );
      // A page as documents are written: a table with cells that reach over rows and columns, code in a
      // block of its own (one of them inside a shadow root), a time said in words.
      case '/reading':
        return html(
          page(
            name,
            `<h1>Reading</h1>
             <table>
               <tr><th rowspan="2">Rank</th><th colspan="2" aria-sort="descending">Height</th><th rowspan="2">City</th></tr>
               <tr><th>m</th><th>ft</th></tr>
               <tr><td rowspan="2">8</td><td>530</td><td>1,740</td><td>Guangzhou</td></tr>
               <tr><td>530</td><td>1,740</td><td>Tianjin</td></tr>
               <tr><td>10</td><td>527.7</td><td>1,731</td><td>Beijing</td></tr>
             </table>
             <h2>Install</h2>
             <pre id="plain-code">def run():
    if ready:
        go()

run()</pre>
             <code-sample></code-sample>
             <p>Posted <time datetime="2026-11-30T08:15:00Z">last week</time>.</p>
             <script>
               customElements.define('code-sample', class extends HTMLElement {
                 connectedCallback() {
                   const pre = document.createElement('pre');
                   pre.textContent = 'steps:\\n  - build\\n  - test';
                   this.attachShadow({ mode: 'open' }).append(pre);
                 }
               });
             </script>`,
          ),
        );
      // Things to click that have no words: icons, called what their title says. And words made to be clicked by
      // the pointer's hand alone (the page listens on the document), at one end of a wide line.
      case '/icons':
        return html(
          page(
            name,
            `<h1>Rows</h1><p id="did"></p>
             <table><tr><th>Name</th><th>Action</th></tr>
             <tr><td>Alpha</td><td><span id="del" title="Delete" style="display:inline-block;width:16px;height:16px;background:red"></span> <span id="edit" title="Edit" style="display:inline-block;width:16px;height:16px"><svg width="16" height="16"><path d="M0 0h16v16z"/></svg></span> <span id="more">more</span></td></tr></table>
             <div id="refresh" title="Refresh" style="width:20px;height:20px;background:green"></div>
             <p id="pager" style="width:600px"><span style="cursor:pointer">Older</span> <a href="#top" style="display:inline-block;width:400px">Back to the top</a></p>
             <script>for (const id of ['del', 'edit', 'more', 'refresh']) document.getElementById(id).addEventListener('click', () => { document.getElementById('did').textContent = 'did ' + id; });
               document.addEventListener('click', (event) => { if (event.target.closest('#pager')) document.getElementById('did').textContent = 'did ' + event.target.textContent; });</script>`,
          ),
        );
      // A table built of `div`s, as list pages of applications are: a row whose cells are in a link to the
      // person's page, one whose cells are in a `div` that listens for clicks, and a plain one.
      case '/people':
        return html(
          page(
            name,
            `<h1>People</h1><p id="did"></p>
             <div role="table" aria-label="People">
               <div role="row"><span role="columnheader">Name</span> <span role="columnheader">Age</span></div>
               <div role="row"><a href="#alice" style="display:flex;gap:8px"><span role="cell">Alice</span><span role="cell">30</span></a></div>
               <div role="row"><div id="bob" style="display:flex;gap:8px;cursor:pointer"><span role="cell">Bob</span><span role="cell">41</span></div></div>
               <div role="row" style="display:flex;gap:8px"><span role="cell">Carol</span><span role="cell">52</span></div>
             </div>
             <script>document.getElementById('bob').addEventListener('click', () => { document.getElementById('did').textContent = 'opened Bob'; });</script>`,
          ),
        );
      // Fields whose value the page sets apart from what assistive technology is told: a number field of a
      // component library, whose aria-valuenow follows the value only when it is committed (on change), and a
      // slider set by the page's script with its aria-valuenow left as the markup wrote it.
      case '/values':
        return html(
          page(
            name,
            `<h1>Order</h1>
             <p><label for="qty">Quantity</label> <input id="qty" role="spinbutton" autocomplete="off" aria-valuemin="0" aria-valuemax="99" aria-valuenow="0" value="0"> <button id="up" aria-label="Increase">+</button></p>
             <p><label for="budget">Budget</label> <input id="budget" type="range" min="0" max="10000" step="500" value="1000" aria-valuenow="1000"> <button id="preset">Preset</button></p>
             <script>
               const qty = document.getElementById('qty'), budget = document.getElementById('budget');
               qty.addEventListener('change', () => qty.setAttribute('aria-valuenow', qty.value));
               document.getElementById('up').addEventListener('click', () => { qty.value = Number(qty.value) + 1; });
               document.getElementById('preset').addEventListener('click', () => { budget.value = 4000; });
             </script>`,
          ),
        );
      // A menu that opens and closes, as a site's account menu does, and terms written as one long paragraph.
      case '/account':
        return html(
          page(
            name,
            `<h1>Account</h1>
             <button id="menu-button" aria-expanded="false" aria-controls="account-menu">Account menu</button>
             <nav id="account-menu" aria-label="Your account" hidden><a href="#profile">Profile</a> <a href="#sign-out">Sign out</a></nav>
             <section aria-labelledby="terms-title"><h2 id="terms-title">Terms</h2><p id="terms">${'By using this service you agree to keep your password to yourself and to tell us when it is lost. '.repeat(12)}</p></section>
             <script>
               const button = document.getElementById('menu-button'), menu = document.getElementById('account-menu');
               button.addEventListener('click', () => { menu.hidden = !menu.hidden; button.setAttribute('aria-expanded', String(!menu.hidden)); });
             </script>`,
          ),
        );
      // Controls drawn by an icon font, as a map's are: named by aria-label, or by nothing but the icon's class
      // (its picture is a character of the private use area, from the style sheet or in the markup).
      case '/glyphs':
        return html(
          page(
            name,
            `<h1>Map</h1><p id="did"></p>
             <style>.bi::before { content: "\\f64d"; }</style>
             <div><a href="#" aria-label="Zoom in" onclick="did.textContent = 'in'"><i class="bi"></i></a><a href="#" aria-label="Zoom out" onclick="did.textContent = 'out'"><i class="bi"></i></a></div>
             <div><button aria-label="Show my location"><i class="bi"></i></button> <button><i class="icon-close">&#xe601;</i></button></div>
             <p><a href="/next"><i class="bi"></i> Next page</a></p>`,
          ),
        );
      // Several things called the same: a link and two fields; a sheet over the page with its own; items of
      // a list with a control each; a button that is an icon alone.
      case '/matching':
        return html(
          page(
            name,
            `<h1>Matching</h1>
             <p><a href="#email" id="email-link">Email</a></p>
             <form><label>Email <input id="first-email"></label> <button type="button" id="outer-save" onclick="this.dataset.hit = '1'">Save</button></form>
             <form><label>Email <input id="second-email"></label></form>
             <p><label>Notes <input id="notes"></label> <button id="open" onclick="document.getElementById('sheet').hidden = false">Edit</button></p>
             <div id="sheet" role="dialog" aria-modal="true" aria-label="Edit entry" hidden>
               <label>Email <input id="sheet-email"></label>
               <button id="sheet-save" onclick="this.dataset.hit = '1'">Save</button>
             </div>
             <ul aria-label="Tasks"><li><input type="checkbox" aria-label="Done"> Write the notes</li><li><input type="checkbox" aria-label="Done"> Fix the redirect</li></ul>
             <p><button id="gen"><i class="fa fa-refresh fa-lg"></i></button></p>`,
          ),
        );
      // Demos of one widget, as a documentation page has them: three look-alike menus under three headings,
      // each heading beside its demo rather than around it, and one that is always open further down.
      case '/demos':
        return html(
          page(
            name,
            `<h1>Demos</h1>
             ${[
               ['basic', 'Basic'],
               ['default', 'Default value'],
               ['sizes', 'Sizes'],
             ]
               .map(
                 ([id, title]) =>
                   `<h2>${title}</h2><div class="demo" id="${id}"><ul class="menu"><li class="item" onclick="pick('${id}', this)">Zhejiang</li>${id === 'basic' ? `<li class="item" onclick="pick('${id}', this)">Jiangsu</li>` : ''}</ul>${id === 'default' ? '' : '<label>Size <select><option>Small</option><option>Large</option></select></label> <label>Notes <input></label>'}</div>`,
               )
               .join('')}
             <p id="picked">none</p>
             <div style="height:1500px"></div>
             <h2>Panel</h2><div class="demo" id="panel"><ul class="menu"><li class="item" onclick="pick('panel', this)">Zhejiang</li></ul></div>
             <script>function pick(demo, item) { document.getElementById('picked').textContent = demo + ':' + item.textContent; }</script>`,
          ),
        );
      // What can lie over a page: a sign-in frame from another site, a banner with its own close button.
      case '/covered':
        return html(
          page(
            name,
            `<h1>Covered</h1>
             <p><button id="order" onclick="this.textContent = 'ordered'">Order</button></p>
             ${
               url.searchParams.get('by') === 'frame'
                 ? `<iframe id="loginframe" title="Sign in" src="${to}" style="position:fixed;left:0;top:0;width:100vw;height:100vh;border:0;background:#fff"></iframe>`
                 : `<div id="mask" style="position:fixed;inset:0;background:rgba(0,0,0,.3)"><div style="margin:30vh auto;width:240px;background:#fff;padding:12px"><p>Get our news</p><button id="close" onclick="document.getElementById('mask').remove()">Close</button></div></div>`
             }`,
          ),
        );
      // A pop-over a page opens by itself, nested in a positioned header bar and hanging below it over a list of
      // tabs.
      case '/popover':
        return html(
          page(
            name,
            `<div id="header" style="position:absolute;left:0;right:0;top:0;height:40px;background:#eee;z-index:10">
               <span id="account" style="position:relative;display:inline-block">Sign in
                 <div class="popover" onclick="this.dataset.clicked = 'yes'" style="position:absolute;left:0;top:36px;width:420px;height:160px;background:#fff;border:1px solid #999">
                   <div class="popover-content" style="position:relative"><p>After signing in you can: keep your history</p><button id="later" onclick="this.closest('.popover').remove()">Later</button></div>
                 </div>
               </span>
               <a href="#home">Home</a> <a href="#games">Games</a>
             </div>
             <ul id="tabs" style="position:relative;top:100px;display:flex;gap:0;list-style:none;padding:0;margin:0">
               <li style="width:100px">All</li><li id="music" style="width:100px" onclick="this.textContent = 'music chosen'">Music</li>
             </ul>`,
          ),
        );
      // A preview in a frame that the page's Run button replaces with a new frame, as a code playground does.
      case '/preview':
        return html(
          page(
            name,
            `<h1>Playground</h1><p><button id="run" onclick="const old = document.getElementById('preview'); const next = old.cloneNode(); next.srcdoc = old.srcdoc.replace('Run 0', 'Run ' + (Number(old.dataset.runs) + 1)); next.dataset.runs = Number(old.dataset.runs) + 1; old.replaceWith(next);">Run</button></p>
             <iframe id="preview" title="Preview" data-runs="0" style="width:300px;height:120px" srcdoc="<h2>Output</h2><p>Run 0</p><button>Again</button>"></iframe>`,
          ),
        );
      // Fields that take text their own way: one that takes keys alone (what is put in otherwise is undone),
      // one that keeps what it had, one that writes a number in its own form.
      case '/fields':
        return html(
          page(
            name,
            `<h1>Fields</h1>
             <p><label>Station <input id="station"></label></p>
             <p><label>Kept <input id="kept" value="old"></label></p>
             <p><label>Phone <input id="phone"></label></p>
             <script>
               const station = document.getElementById('station'); let typed = '';
               station.addEventListener('keydown', (event) => { if (event.key.length === 1) { typed += event.key; station.value = typed; event.preventDefault(); } });
               station.addEventListener('input', () => { station.value = typed; });
               const kept = document.getElementById('kept');
               kept.addEventListener('input', () => { kept.value = 'old'; });
               const phone = document.getElementById('phone');
               phone.addEventListener('input', () => { const digits = phone.value.replace(/\\D/g, ''); phone.value = digits.length > 3 ? digits.slice(0, 3) + '-' + digits.slice(3) : digits; });
             </script>`,
          ),
        );
      // Editors made as code editors are: the text is the editor's own, drawn as lines with numbers beside
      // them, and typed into a textarea kept out of sight. What is typed is indented and its brackets closed,
      // as code editors do; a paste comes in as it is, except in the editor that rewrites pastes too.
      case '/editor':
        return html(
          page(
            name,
            `<h1>Editor</h1>
             <main>
               <div id="code" class="editor"></div>
               <div id="mangled" class="editor"></div>
             </main>
             <style>
               .editor { position: relative; width: 420px; height: 150px; border: 1px solid #999; margin: 8px 0; font: 13px monospace; overflow: hidden }
               .editor textarea { position: absolute; left: 0; top: 0; width: 1px; height: 1px; opacity: 0; padding: 0; border: 0 }
               .editor .gutter { position: absolute; left: 0; top: 0; width: 24px; text-align: right; color: #999 }
               .editor .lines { position: absolute; left: 32px; top: 0; white-space: pre }
             </style>
             <script>
               window.editors = {};
               for (const box of document.querySelectorAll('.editor')) {
                 box.innerHTML = '<textarea></textarea><div class="gutter"></div><div class="lines"></div>';
                 const [input, gutter, lines] = box.children;
                 const editor = (window.editors[box.id] = { text: 'let a = 1;', all: false });
                 const draw = () => {
                   gutter.innerHTML = editor.text.split('\\n').map((_line, at) => '<div>' + (at + 1) + '</div>').join('');
                   lines.replaceChildren(...editor.text.split('\\n').map((line) => { const div = document.createElement('div'); div.textContent = line || '\\u200b'; return div; }));
                 };
                 const typed = (text) => text.replace(/\\n/g, '\\n  ').replace(/\\{/g, '{}');
                 const put = (piece) => { editor.text = editor.all ? piece : editor.text + piece; editor.all = false; draw(); };
                 input.addEventListener('keydown', (event) => {
                   if ((event.ctrlKey || event.metaKey) && event.key === 'a') { editor.all = true; event.preventDefault(); }
                   else if (event.key === 'Delete' || event.key === 'Backspace') { if (editor.all) put(''); event.preventDefault(); }
                 });
                 input.addEventListener('paste', (event) => { event.preventDefault(); const text = event.clipboardData.getData('text/plain'); put(box.id === 'mangled' ? typed(text) : text); });
                 input.addEventListener('input', () => { const text = input.value; input.value = ''; put(typed(text)); });
                 box.addEventListener('mousedown', (event) => { event.preventDefault(); input.focus(); });
                 draw();
               }
             </script>`,
          ),
        );
      // Rich-text editors, written in place (contenteditable). #blocks keeps
      // its own selection, taken from the page's as it changes, and its select-all key selects the paragraph
      // the caret is in before all of it; a paste replaces the paragraphs selected. #marks formats a paste as
      // markdown would. #keys takes nothing but keys. #plain is a contenteditable and nothing more.
      case '/rich':
        return html(
          page(
            name,
            `<h1>Rich text</h1>
             <div id="blocks" class="rich" contenteditable="true"></div>
             <div id="marks" class="rich" contenteditable="true"><p>Old notes</p></div>
             <div id="keys" class="rich" contenteditable="true">Old text</div>
             <div id="plain" class="rich" contenteditable="true">Plain old text</div>
             <style>.rich { width: 420px; min-height: 40px; border: 1px solid #999; margin: 8px 0; white-space: pre-wrap }</style>
             <script>
               const blocks = document.getElementById('blocks');
               window.paragraphs = ['First paragraph', 'Second paragraph'];
               let chosen = [0, 0];
               const draw = () => blocks.replaceChildren(...paragraphs.map((words) => { const p = document.createElement('p'); p.textContent = words || '\\u200b'; return p; }));
               const select = (from, to) => {
                 const range = document.createRange();
                 range.setStartBefore(blocks.children[from]);
                 range.setEndAfter(blocks.children[to]);
                 getSelection().removeAllRanges();
                 getSelection().addRange(range);
                 chosen = [from, to];
               };
               document.addEventListener('selectionchange', () => {
                 const range = getSelection().rangeCount ? getSelection().getRangeAt(0) : null;
                 if (!range || !blocks.contains(range.commonAncestorContainer)) return;
                 const touched = [...blocks.children].map((p, at) => (range.intersectsNode(p) ? at : -1)).filter((at) => at >= 0);
                 if (touched.length) chosen = [touched[0], touched.at(-1)];
               });
               const replace = (lines) => {
                 paragraphs.splice(chosen[0], chosen[1] - chosen[0] + 1, ...lines);
                 if (!paragraphs.length) paragraphs.push('');
                 draw();
                 chosen = [0, 0];
               };
               blocks.addEventListener('keydown', (event) => {
                 if ((event.ctrlKey || event.metaKey) && event.key === 'a') {
                   event.preventDefault();
                   if (getSelection().isCollapsed) select(chosen[0], chosen[0]);
                   else select(0, paragraphs.length - 1);
                 } else if (event.key === 'Delete' || event.key === 'Backspace') {
                   event.preventDefault();
                   replace([]);
                 }
               });
               blocks.addEventListener('paste', (event) => { event.preventDefault(); replace(event.clipboardData.getData('text/plain').split('\\n')); });
               draw();
               const marks = document.getElementById('marks');
               marks.addEventListener('paste', (event) => {
                 event.preventDefault();
                 const lines = event.clipboardData.getData('text/plain').split('\\n');
                 marks.innerHTML = lines.map((line) => {
                   const inline = line.replace(/\\*([^*]+)\\*/g, '<em>$1</em>');
                   if (/^- /.test(line)) return '<ul><li>' + inline.slice(2) + '</li></ul>';
                   if (/^\\d+\\. /.test(line)) return '<ol><li>' + inline.replace(/^\\d+\\. /, '') + '</li></ol>';
                   return '<p>' + inline + '</p>';
                 }).join('');
               });
               const keys = document.getElementById('keys');
               keys.addEventListener('paste', (event) => event.preventDefault());
               keys.addEventListener('beforeinput', (event) => event.preventDefault());
               keys.addEventListener('keydown', (event) => {
                 if (event.key.length !== 1 || event.ctrlKey || event.metaKey) return;
                 event.preventDefault();
                 const range = getSelection().getRangeAt(0);
                 range.deleteContents();
                 const typed = document.createTextNode(event.key);
                 range.insertNode(typed);
                 range.setStartAfter(typed);
                 getSelection().removeAllRanges();
                 getSelection().addRange(range);
               });
             </script>`,
          ),
        );
      // A page built as an application is: no headings, and controls wrapped in layers of plain elements
      // that each listen for clicks. What was clicked first is said.
      case '/console':
        return html(
          page(
            name,
            `<header>
               <div id="bar" onclick="did(event, 'bar')"><div onclick="did(event, 'bar-inner')">
                 <div onclick="did(event, 'monitor-box')"><a href="#monitor" onclick="did(event, 'monitor')">Monitor</a></div>
                 <div onclick="did(event, 'firms-box')"><a href="#firms" onclick="did(event, 'firms')">Firms</a></div>
                 <div onclick="did(event, 'search-box')"><input id="search" readonly aria-label="Company or function" placeholder="Search"></div>
               </div></div>
             </header>
             <nav aria-label="Main">
               <div role="tree" aria-label="Menu">
                 <div role="treeitem" aria-label="Reports" aria-expanded="true">Reports<div role="group"><div role="treeitem" aria-label="Daily">Daily</div></div></div>
                 <div role="treeitem" aria-label="Alerts">Alerts</div>
               </div>
             </nav>
             <main>
               <div onclick="did(event, 'sites-box')"><div id="sites" onclick="did(event, 'sites')">Sites 6</div></div>
               <div onclick="did(event, 'home-outer')"><div onclick="did(event, 'home-box')"><div id="home" title="Home" onclick="did(event, 'home')">Home, welcome back!</div></div></div>
               <div onclick="did(event, 'load')">Load: running smoothly <div role="progressbar" aria-valuenow="3" aria-valuemin="0" aria-valuemax="100">3%</div></div>
               <div onclick="did(event, 'card')"><span>Quarterly report</span> <button onclick="did(event, 'open')">Open</button></div>
               <div role="tablist" aria-label="Views"><div role="tab" aria-selected="true" tabindex="0">Overview</div><div role="tab" aria-selected="false" tabindex="-1">Details</div></div>
               <table aria-label="Holdings"><tr><th>Name</th><th>Price</th></tr><tr><td>Alpha</td><td>10</td></tr><tr><td>Beta</td><td>12</td></tr></table>
               <form aria-label="Filter"><label>Code <input name="code"></label> <button type="button">Apply</button></form>
             </main>
             <dialog open aria-label="Notice">Markets close at 15:00</dialog>
             <p id="did">nothing yet</p>
             <script>function did(event, what) { if (event.seen) return; event.seen = true; document.getElementById('did').textContent = 'did ' + what; }</script>`,
          ),
        );
      case '/echo':
        return html(
          page(
            name,
            `<h1>Echo</h1><p id="got">${req.method} ${body} from ${new URL(req.headers.referer ?? 'http://none/none').pathname}</p>`,
          ),
        );
      case '/widgets':
        return html(
          page(
            name,
            `<h1>Widgets</h1>
             <p style="display:none" id="hidden-copy">Item 1</p>
             <ul id="items"><li class="item">Item 1</li><li class="item">Item 2</li></ul>
             <p><label for="toggle" id="toggle-label">Toggle All</label><input id="toggle" type="checkbox"> <a href="#all" id="all-link">All</a> <a href="#active">Active</a></p>
             <div id="hover" style="width:120px;height:40px;background:#ddd" onmouseenter="document.getElementById('caption').hidden = false">Hover me</div><p id="caption" hidden>name: user2</p>
             <div id="menu" style="width:120px;height:40px;background:#cde" oncontextmenu="event.preventDefault(); this.textContent = 'context menu opened'">Right-click me</div>
             <p id="edit" ondblclick="this.textContent = 'editing'">Double-click me</p>
             <p><input id="keys" aria-label="Keys" onkeydown="document.getElementById('pressed').textContent = [event.ctrlKey ? 'Control' : '', event.shiftKey ? 'Shift' : '', event.key].filter(Boolean).join('+')"> <span id="pressed"></span></p>
             <div id="plain" onclick="this.textContent = 'plain clicked'" style="cursor:pointer;width:160px">Plain box</div>
             <p><button id="load" onclick="setTimeout(() => { const p = document.createElement('p'); p.id = 'loaded'; p.textContent = 'Loaded late'; document.body.append(p) }, 700)">Load</button></p>
             <div id="columns" style="display:flex;gap:8px">
               <div class="column" id="a" draggable="true" style="width:80px;height:50px;background:#eee">A</div>
               <div class="column" id="b" draggable="true" style="width:80px;height:50px;background:#eee">B</div>
             </div>
             <div id="box" style="box-sizing:border-box;position:relative;width:100px;height:80px;border:1px solid #333"><div id="grip" style="position:absolute;right:0;bottom:0;width:14px;height:14px;background:#333;cursor:nwse-resize"></div></div>
             <canvas id="canvas" width="80" height="40" style="border:1px solid #999"></canvas>
             <p><button id="alert" onclick="alert('Saved!')">Alert</button> <button id="confirm" onclick="document.getElementById('answer').textContent = confirm('Delete it?') ? 'deleted' : 'kept'">Confirm</button> <span id="answer"></span></p>
             <form onsubmit="event.preventDefault(); document.getElementById('answer').textContent = confirm('Send it?') ? 'sent' : 'not sent'"><input id="ask" aria-label="Ask" onkeydown="if (event.key === '?') document.getElementById('answer').textContent = confirm('Why?') ? 'why yes' : 'why not'"></form>
             <shadow-card></shadow-card>
             <iframe id="inner" title="Inner frame" style="width:300px;height:120px" srcdoc="<p>Inside the frame</p><button onclick=&quot;this.textContent='frame clicked'&quot;>Frame button</button><div id='editor' contenteditable='true' aria-label='Editor' style='border:1px solid #999;min-height:20px'>Draft</div>"></iframe>
             <div style="height:900px"></div>
             <p><button id="low" onclick="this.textContent = 'low clicked'">Low button</button></p>
             <div style="height:500px"></div>
             <div id="sticky" style="position:fixed;left:0;right:0;bottom:0;height:70px;background:#fc9">Sticky footer</div>
             <div id="veil" hidden style="position:fixed;inset:0;background:rgba(0,0,0,.2)">Veil</div>
             <script>
               // HTML5 drag and drop: dropping one column on the other swaps their letters.
               let dragged = null;
               for (const column of document.querySelectorAll('.column')) {
                 column.addEventListener('dragstart', (event) => { dragged = column; event.dataTransfer.setData('text/plain', column.id); });
                 column.addEventListener('dragover', (event) => event.preventDefault());
                 column.addEventListener('drop', (event) => { event.preventDefault(); if (dragged && dragged !== column) [dragged.textContent, column.textContent] = [column.textContent, dragged.textContent]; });
               }
               // A box resized by its grip, by the pointer.
               const box = document.getElementById('box'), grip = document.getElementById('grip'); let from = null;
               grip.addEventListener('mousedown', (event) => { from = { x: event.clientX, y: event.clientY, w: box.offsetWidth, h: box.offsetHeight }; event.preventDefault(); });
               addEventListener('mousemove', (event) => { if (from) { box.style.width = from.w + event.clientX - from.x + 'px'; box.style.height = from.h + event.clientY - from.y + 'px'; } });
               addEventListener('mouseup', () => { from = null; });
               customElements.define('shadow-card', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<p>Text in the shadow</p><button id="deep">Shadow button</button>'; this.shadowRoot.getElementById('deep').onclick = (event) => { event.target.textContent = 'shadow clicked'; }; } });
             </script>`,
          ),
        );
      case '/long':
        return html(
          page(
            name,
            `<h1>Handbook</h1><p>About this handbook.</p>${Array.from(
              { length: 40 },
              (_item, index) =>
                `<section><h2>Chapter ${index + 1}</h2><p>${`Text of chapter ${index + 1}. `.repeat(40)}</p>${index === 26 ? '<h3>Limits</h3><table><tr><th>Setting</th><th>Value</th></tr><tr><td>Maximum uploads</td><td>42 a day</td></tr></table>' : ''}</section>`,
            ).join('')}`,
          ),
        );
      case '/debug':
        return html(
          page(
            name,
            `<h1>Board</h1><img src="/img/avatar.png" alt="avatar"><p id="who"></p>
             <p><button id="add">Add</button> <button id="stats">Stats</button> <span id="out"></span></p>
             <script>
console.warn('deprecated: use v2');
fetch('/api/profile').then((r) => r.ok ? r.json() : { name: 'Guest' }).then((p) => { document.getElementById('who').textContent = 'Signed in as ' + p.name; });
document.getElementById('add').addEventListener('click', () => {
  const payload = { tags: state.tags.split(',') };
  fetch('/order', { method: 'POST', body: JSON.stringify(payload) });
});
document.getElementById('stats').addEventListener('click', async () => {
  const slow = await fetch('/slow'); const bad = await fetch('/fail'); await bad.text();
  document.getElementById('out').textContent = 'stats ' + slow.status + ' ' + bad.status;
});
             </script>`,
          ),
        );
      case '/media':
        return html(
          page(
            name,
            `<h1>Media</h1><p id="width"></p><p id="scheme"></p>
             <style>@media (max-width: 500px) { #narrow { display: block !important } }</style><p id="narrow" style="display:none">Narrow layout</p>
             <script>const show = () => { document.getElementById('width').textContent = 'width ' + innerWidth; document.getElementById('scheme').textContent = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }; show(); addEventListener('resize', show); matchMedia('(prefers-color-scheme: dark)').addEventListener('change', show);</script>`,
          ),
        );
      // What a page logs that is not words: an object, an error, an element.
      case '/objects':
        return html(
          page(
            name,
            `<h1>Objects</h1><button id="save" class="primary">Save</button> <button id="refuse">Refuse</button>
             <script>
               document.getElementById('save').addEventListener('click', () => {
                 console.error('save failed:', { code: 403, msg: 'denied', detail: { field: 'email', rules: ['required'] } });
                 console.warn(new TypeError('quota is not a number'));
                 console.log(document.getElementById('save'));
               });
               // Styled words, and a value thrown that is no error.
               document.getElementById('refuse').addEventListener('click', () => {
                 console.log('%cWelcome%c to %s', 'color: #1677ff; font-weight: bold;', '', 'the shop');
                 throw { code: 403, reason: 'denied' };
               });
             </script>`,
          ),
        );
      // Where time goes: a long task while loading, a banner put in late that moves what is under it, a button
      // whose handler keeps the main thread busy.
      case '/perf':
        return html(
          page(
            name,
            `<h1>Perf</h1>
             <p id="hero" style="font-size:40px">The largest text on this page, drawn first of all.</p>
             <p><button id="crunch">Crunch</button> <span id="sum"></span></p>
             <script>
               function crunchNumbers() {
                 let total = 0;
                 const until = performance.now() + 150;
                 while (performance.now() < until) total += Math.sqrt(Math.random());
                 return total;
               }
               document.getElementById('crunch').onclick = () => { document.getElementById('sum').textContent = String(crunchNumbers() > 0); };
               // Give the measured task its own turn, separate from document parsing and first paint.
               setTimeout(crunchNumbers, 50);
               setTimeout(() => {
                 const banner = document.createElement('div');
                 banner.style.height = '120px';
                 banner.textContent = 'Late banner';
                 document.body.insertBefore(banner, document.getElementById('hero'));
               }, 300);
             </script>`,
          ),
        );
      // Code loaded and not used: a script with a function only a click runs and one nothing runs, styles for
      // elements the page does not have.
      case '/coverage':
        return html(
          page(
            name,
            `<h1>Coverage</h1><p><button id="open">Open</button></p><div id="panel"></div>
             <script>document.getElementById('open').onclick = () => openPanel();</script>`,
            '<link rel="stylesheet" href="/cover.css"><script src="/cover.js"></script>',
          ),
        );
      case '/cover.js':
        return send(
          200,
          'text/javascript',
          `function openPanel() {\n  document.getElementById('panel').textContent = 'opened';\n}\nfunction neverCalled() {\n${Array.from({ length: 60 }, (_item, index) => `  console.log('a line of code that never runs, number ${index}');`).join('\n')}\n}\n`,
        );
      case '/cover.css':
        return send(
          200,
          'text/css',
          `h1 { color: navy; }\n${Array.from({ length: 40 }, (_item, index) => `.never-there-${index} { color: red; margin: ${index}px; }`).join('\n')}\n`,
        );
      // Rules that fight over an element: a file of styles, a <style> in the page, an inline style, !important.
      case '/styles':
        return html(
          page(
            name,
            `<h1>Styles</h1>
             <style>
               .card { font-family: serif; padding: 4px }
             </style>
             <div class="card">
               <button id="save" class="primary hidden" style="border-radius: 3px">Save</button>
               <button id="plain">Plain</button>
               <p id="note" class="note">Note</p>
             </div>
             <div style="display: flex"><button id="in-row">In a row</button></div>`,
            '<link rel="stylesheet" href="/app.css">',
          ),
        );
      case '/app.css':
        return send(
          200,
          'text/css',
          '.primary {\n  display: inline-block;\n  color: #fff;\n  margin: 0 4px;\n}\n.hidden { display: none !important; }\n.note { color: red; }\n#note { color: green; }\n',
        );
      // A terminal drawn on a canvas, as a hosting panel's is: nothing of it is text on the page.
      case '/terminal':
        return html(
          page(
            name,
            `<h1>Terminal</h1><canvas id="screen" width="480" height="120"></canvas>
             <p><button id="ls">Run ls</button></p>
             <script>
               const screen = document.getElementById('screen').getContext('2d');
               let written = '';
               window.received = 0;
               const ws = new WebSocket('ws://' + location.host + '/ws');
               ws.onmessage = (event) => {
                 window.received += 1;
                 if (typeof event.data !== 'string') return;
                 written += event.data;
                 screen.clearRect(0, 0, 480, 120);
                 written.replace(/\\x1b\\[[0-9;?]*[A-Za-z]|\\x1b\\][^\\x07\\x1b]*(\\x07|\\x1b\\\\)/g, '').split('\\n').slice(-6)
                   .forEach((line, index) => screen.fillText(line, 4, 16 + index * 18));
               };
               document.getElementById('ls').onclick = () => { for (const key of ['l', 's', '\\r']) ws.send(key); };
             </script>`,
          ),
        );
      case '/slow':
        await new Promise((done) => setTimeout(done, 1200));
        return send(200, 'application/json', '{"slow":true}');
      // A page whose rows come from the server `ms` late, as a dashboard's do; Search asks for them again. Beside
      // it, what keeps going on a page by itself: a long poll (`held`), an event stream and a WebSocket
      // (`streams`), and a request never answered (`hanging`). `script` and `fetch`: an address the page loads a
      // script from, or asks, as it loads (another site's counter); `busy`: a page that never stops (a frame that
      // never comes, a request never answered, an element changed every 50 ms).
      case '/late':
      case '/held':
      case '/streams':
      case '/hanging': {
        const ms = Number(url.searchParams.get('ms') ?? 300);
        const script = url.searchParams.get('script');
        const asked = url.searchParams.get('fetch');
        const going = {
          '/late': '',
          '/held': `(async function poll() { try { const r = await fetch('/held-wait'); document.title = 'Held ' + (await r.text()); } catch {} setTimeout(poll, 10); })();`,
          '/streams': `new EventSource('/events').onmessage = (event) => { document.getElementById('event').textContent = 'Event ' + event.data; }; new WebSocket('ws://' + location.host + '/ws');`,
          '/hanging': `document.getElementById('go').onclick = () => { fetch('/hang'); document.getElementById('said').textContent = 'asked'; };`,
        }[url.pathname];
        return html(
          page(
            name,
            `<h1>Figures</h1><p><button id="go">Search</button> <button id="local">Local</button></p>
             <p id="count">No data, 0 rows</p><ul id="rows"></ul><p id="said"></p><p id="event"></p>
             ${script ? `<script async src="${script}"></script>` : ''}
             ${url.searchParams.has('busy') ? `<iframe title="Never" src="/hang"></iframe><p id="clock"></p><script>fetch('/hang'); setInterval(() => { document.getElementById('clock').textContent = String(Date.now()); }, 50);</script>` : ''}
             <script>
               ${asked ? `fetch(${literal(asked)}).catch(() => {});` : ''}
               const show = (rows) => { document.getElementById('count').textContent = 'Total ' + rows.length + ' rows'; document.getElementById('rows').innerHTML = rows.map((row) => '<li>' + row + '</li>').join(''); };
               fetch('/data?ms=${ms}').then((r) => r.json()).then(show);
               document.getElementById('go').onclick = () => fetch('/data?ms=${ms}&q=again').then((r) => r.json()).then((rows) => show(rows.map((row) => 'Found ' + row)));
               document.getElementById('local').onclick = () => { document.getElementById('said').textContent = 'local'; };
               ${going}
             </script>`,
          ),
        );
      }
      // A field that searches as it is typed into, asking the server 300 ms after the typing stops (a remote
      // search of a select, as Element Plus has it); and a plain field.
      case '/suggest':
        return html(
          page(
            name,
            `<h1>Suggest</h1>
             <p><label>City <input id="city" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="options"></label></p>
             <ul id="options" role="listbox"></ul>
             <p><label>Note <input id="note"></label></p>
             <script>
               const city = document.getElementById('city');
               const options = document.getElementById('options');
               let timer;
               city.addEventListener('input', () => {
                 clearTimeout(timer);
                 options.innerHTML = '<li>Loading</li>';
                 timer = setTimeout(() => fetch('/data?ms=150&q=' + encodeURIComponent(city.value)).then((r) => r.json()).then((rows) => {
                   options.innerHTML = rows.map((row) => '<li role="option">' + city.value + ' ' + row + '</li>').join('');
                   city.setAttribute('aria-expanded', 'true');
                 }), 300);
               });
             </script>`,
          ),
        );
      case '/data':
        await new Promise((done) => setTimeout(done, Number(url.searchParams.get('ms') ?? 0)));
        return send(200, 'application/json', JSON.stringify(['alpha', 'beta', 'gamma']));
      // Answered after 20 s, or when the server ends.
      case '/held-wait':
        await new Promise((done) => setTimeout(done, 20_000));
        return res.destroyed ? undefined : send(200, 'text/plain', 'tick');
      case '/events': {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        let count = 0;
        const timer = setInterval(() => res.write(`data: ${++count}\n\n`), 500);
        return void res.on('close', () => clearInterval(timer));
      }
      case '/fail':
        return send(500, 'application/json', '{"error":"it broke"}');
      default:
        return send(404, 'text/plain', 'not found');
    }
  });
  // `/ws`: a shell as a terminal's server would be, writing what a terminal shows (colours, a title, the marks a
  // shell sets) and echoing what is typed; `ls` and Enter list two files.
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://site');
    hits.push({
      method: 'GET',
      path: url.pathname,
      cookie: req.headers.cookie ?? '',
      body: '',
    });
    if (url.pathname !== '/ws') return void socket.destroy();
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.send(`\x1b]0;user@${name}: ~\x07Welcome to \x1b[1;32m${name}\x1b[0m\r\n`);
      ws.send(Buffer.from([1, 2, 3, 4]));
      ws.send('\x1b]633;A\x1b\\\x1b[?2004h$ ');
      ws.on('message', (data, binary) => {
        const typed = binary ? '' : String(data);
        if (typed === '\r')
          ws.send('\x1b[?2004l\r\r\nfile-a  file-b\r\n\x1b]633;D\x07\x1b[?2004h$ ');
        else if (typed.length === 1) ws.send(typed);
      });
    });
  });
  await new Promise<void>((done) => server.listen(0, host, done));
  const origin = `http://${host}:${(server.address() as AddressInfo).port}`;
  return {
    name,
    origin,
    hits,
    asked: (path) => hits.filter((hit) => hit.path.startsWith(path)),
    close: () =>
      new Promise((done) => {
        for (const client of sockets.clients) client.terminate();
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export type ToolResult = { text: string; error: boolean; pictures: number; raw: string };
export type Browser = {
  application: ElectronApplication;
  window: Page;
  // A tool call as Claude makes it; `session`: as the Claude of that conversation.
  claude: (tool: string, args?: Record<string, unknown>, session?: string) => Promise<ToolResult>;
  // Code for the `run` tool.
  run: (code: string, args?: Record<string, unknown>) => Promise<ToolResult>;
  // What the user does in the panel (the calls of browser.mjs).
  user: <T = unknown>(method: string, ...args: unknown[]) => Promise<T>;
  state: () => Promise<any>;
  // Waits for the panel to ask the user something, and gives the question.
  asked: (kind?: string) => Promise<any>;
  // Something run in the page of a tab, as the page itself: not by Claude's session.
  inTab: <T = unknown>(address: string, script: string) => Promise<T>;
  close: () => Promise<void>;
};

// `keep`: on the profile as an earlier run of the program left it (its tabs, its settings).
export async function startBrowser(profileName: string, { keep = false } = {}): Promise<Browser> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== 'ELECTRON_RUN_AS_NODE') env[name] = value;
  const profile = resolve(`.local/ui-test/${profileName}`);
  if (!keep) rmSync(profile, { recursive: true, force: true });
  const application = await _electron.launch({
    args: [resolve('apps/desktop'), '--smoke-test', '--lang=zh-CN', ...connectionArgs(profile)],
    env,
  });
  // Playwright answers the dialogs of every page it is attached to by itself (it dismisses them) unless
  // someone listens: the pages of the browser's tabs are among them, and their dialogs are the program's.
  const leave = (page: Page) => void page.on('dialog', () => {});
  application.windows().forEach(leave);
  application.on('window', leave);
  application.context().on('page', leave);
  const window = await signInWindow(application);
  let serial = 0;
  const claude: Browser['claude'] = async (tool, args = {}, session) => {
    const id = ++serial;
    const raw = await application.evaluate(
      (_electron, [body, session]) =>
        (
          globalThis as unknown as {
            browserMcpForTests: (body: string, session?: string) => Promise<string>;
          }
        ).browserMcpForTests(body, session),
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: tool, arguments: args },
        }),
        session,
      ] as const,
    );
    const message = raw.trimStart().startsWith('{')
      ? JSON.parse(raw)
      : raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => JSON.parse(line.slice(5)))
          .find((entry) => entry.id === id);
    if (!message?.result) return { text: '', error: true, pictures: 0, raw };
    const content: { type: string; text?: string }[] = message.result.content ?? [];
    return {
      text: content
        .filter((item) => item.type === 'text')
        .map((item) => item.text)
        .join('\n'),
      error: !!message.result.isError,
      pictures: content.filter((item) => item.type === 'image').length,
      raw,
    };
  };
  const user: Browser['user'] = (method, ...args) =>
    window.evaluate(
      ([name, rest]) =>
        (
          window as unknown as {
            desktop: { browser: { call: (...all: unknown[]) => Promise<unknown> } };
          }
        ).desktop.browser.call(name as string, ...(rest as unknown[])),
      [method, args] as const,
    ) as Promise<never>;
  const state = () => user<any>('state');
  return {
    application,
    window,
    claude,
    run: (code, args = {}) => claude('run', { code, ...args }),
    user,
    state,
    async asked(kind) {
      let found: any;
      await expect
        .poll(
          async () => {
            found = (await state()).agent.prompts.find(
              (prompt: any) => !kind || prompt.kind === kind,
            );
            return !!found;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      return found;
    },
    // A tab on its way to the address is waited for: what the panel shows as its address runs ahead of what the
    // tab has loaded, and a script run before the page is there finds nothing of it.
    inTab: (address, script) =>
      application.evaluate(
        async ({ webContents }, [start, code]) => {
          const tab = () =>
            webContents.getAllWebContents().find((item) => item.getURL().startsWith(start));
          for (let waited = 0; waited < 5000; waited += 50) {
            const there = tab();
            if (there && !there.isLoadingMainFrame()) break;
            await new Promise((done) => setTimeout(done, 50));
          }
          const contents = tab();
          if (!contents) throw new Error(`No tab at ${start}`);
          return contents.executeJavaScript(code);
        },
        [address, script] as const,
      ) as Promise<never>,
    close: () => closeAtWork(application),
  };
}

// The text of a refusal Claude is given never holds what was refused.
export function expectRefused(result: ToolResult, pattern: RegExp, ...secrets: string[]) {
  expect(result.text).toMatch(pattern);
  for (const secret of secrets) expect(result.text + result.raw).not.toContain(secret);
}

// What the code of a run returned, where it returned JSON: the first part of the result.
export function returned<T = any>(result: ToolResult): T {
  try {
    return JSON.parse(result.text.split('\n\n')[0]) as T;
  } catch {
    throw new Error(`The run did not return JSON:\n${result.text.slice(0, 1500)}`);
  }
}
// The reference a snapshot gives the element on the line that matches.
export function refIn(text: string, line: RegExp): string {
  const found = text.split('\n').find((item) => line.test(item));
  const ref = found && /\[(e\d+)\]|\]\((e\d+)[ )]/.exec(found);
  if (!ref) throw new Error(`No reference on a line matching ${line} in:\n${text}`);
  return ref[1] ?? ref[2];
}

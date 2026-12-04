'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { environment } = require('./fixtures/extension-runtime.cjs');

function meetChat(e) {
  const rows = [];
  let composer;
  const panel = {
    querySelector: () => rows[0],
    querySelectorAll: () => rows,
  };
  const otherComposer = { parentElement: { querySelector: () => null }, getClientRects: () => [1] };
  const roster = [];
  const people = [];
  e.document.document.querySelector = () => null;
  e.document.document.querySelectorAll = selector => {
    if (selector === '[data-participant-id]') return roster;
    if (selector.includes('[data-panel-id="1"]')) {
      return [{ querySelectorAll: () => [] }, { querySelectorAll: () => people }];
    }
    return composer ? [otherComposer, composer] : [otherComposer];
  };
  const open = () => { composer = { id: 'chatTextInput', parentElement: panel, getClientRects: () => [1] }; };
  open();
  return {
    open,
    close() { composer = null; },
    personRow(id, name, avatar) {
      people.push({
        matches: () => true,
        getAttribute: attr => attr === 'data-participant-id' ? id : name,
        querySelector: selector => selector.startsWith('img') ? { src: avatar } : null,
      });
    },
    participant(id, name, avatar) {
      roster.push({
        getAttribute: attr => attr === 'data-participant-id' ? id : null,
        querySelector: selector => selector.includes('data-participant-name') ? { getAttribute: () => name } :
          selector.startsWith('img') ? { src: avatar } : null,
      });
    },
    account(name, avatar) {
      const querySelector = e.document.document.querySelector;
      e.document.document.querySelector = selector => selector.includes('Google Account') ? {
        getAttribute: () => 'Google Account: ' + name + ' (email@example.test)',
        querySelector: () => ({ src: avatar }),
      } : querySelector(selector);
    },
    add(id, sender, text, pending = false, senderId = null, controls = null, classicHeader = null) {
      const group = {
        parentElement: panel,
        getAttribute: attr => attr === 'data-sender-name' ? sender : attr === 'data-sender-id' ? senderId : null,
        matches: selector => (selector.includes("data-sender-name") && !!sender) ||
          (selector === '.Ss4fHf' && !!classicHeader),
        querySelector: selector => selector.includes('.poVWob') && classicHeader?.name ? {
          getAttribute: () => null,
          textContent: classicHeader.name,
          parentElement: { querySelector: () => ({ src: classicHeader.avatar }) },
        } : null,
        closest: () => null,
      };
      const row = {
        parentElement: group,
        matches: selector => selector.includes("data-is-own-message") && !!controls?.self,
        innerText: controls ? text + "\\n" + controls.label : text,
        getAttribute: attr => attr === 'data-message-id' ? id : null,
        closest(selector) {
          if (selector === '[data-pending="true"]') return pending ? row : null;
          return sender ? { getAttribute: () => sender } : null;
        },
        querySelector: selector => selector === '[data-message-text]' && !controls
          ? { innerText: text, querySelector: () => null }
          : selector.startsWith('button,') && controls ? {} : null,
        cloneNode() {
          const copy = { textContent: row.innerText };
          copy.querySelectorAll = selector => selector.startsWith('button,')
            ? [{ remove() { copy.textContent = text; } }] : [];
          return copy;
        },
      };
      rows.push(row);
      return () => { pending = false; };
    },
  };
}

async function start(e, captureChat) {
  await e.page('INJECTED');
  assert.equal((await e.group.dispatch({ type: 'START_RECORDING', captureChat })).ok, true);
  const recordingId = e.posts.findLast(post => post.cmd === 'START').recordingId;
  const session = { recordingId, startTime: e.time.now() };
  await e.page('RECORDING_STARTED', session);
  return session;
}

test('forwards the webcam selection from START_RECORDING to the page recorder', async () => {
  const e = environment();
  await e.page('INJECTED');
  assert.equal((await e.group.dispatch({ type: 'START_RECORDING', captureWebcams: true })).ok, true);
  assert.equal(e.posts.findLast(post => post.cmd === 'START').captureWebcams, true);
});

const htmlDownloads = e => [...e.urls.values()].filter(blob => blob.type.startsWith('text/html'));

test('chat export follows recording lifecycle, deduplicates rows and escapes messages', async () => {
  const e = environment();
  const chat = meetChat(e);
  chat.add('history', 'Maya', 'Before recording');
  const session = await start(e, true);
  await e.time.advance(1000);
  chat.participant('maya-id', 'Maya Rao', 'https://lh3.googleusercontent.com/maya');
  chat.add('first', null, 'Can we align on the next steps for the rollout?', false, 'maya-id');
  await e.time.advance(500);
  chat.add('first', 'Maya Rao', 'Can we align on the next steps for the rollout?');
  await e.page('RECORDING_PAUSED', session);
  chat.add('paused', 'Alex', 'Private while paused');
  await e.time.advance(2500);
  await e.page('RECORDING_RESUMED', session);
  chat.close();
  await e.time.advance(500);
  chat.add('hidden', 'Maya', 'Hidden while closed');
  chat.open();
  await e.time.advance(500);
  chat.add('second', 'Alex Chen', 'Yes — I’ll share the updated plan after this call.');
  chat.add('unsafe', '<Unknown & co>', '<script>alert(1)</script>');
  assert.equal((await e.command('STOP_RECORDING'))[0].ok, true);
  const stoppedAt = e.time.now();
  chat.add('after', 'Maya', 'After stop');
  await e.time.advance(1000);
  e.seed(session.recordingId, 2, { scale: 2000000 });
  await e.page('RECORDING_STOPPED', { ...session, stoppedAt });

  assert.equal(htmlDownloads(e).length, 1);
  const html = await htmlDownloads(e)[0].text();
  assert.match(html, /<img alt="" referrerpolicy="no-referrer" src="https:\/\/lh3\.googleusercontent\.com\/maya">/);
  assert.match(html, /Maya Rao<\/strong><time>00:00:01/);
  assert.match(html, /Alex Chen<\/strong><time>00:00:02/);
  assert.equal(html.match(/next steps/g).length, 1);
  assert.match(html, /&lt;Unknown &amp; co&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /Before recording|Private while paused|Hidden while closed|After stop|<script>/);
  assert.doesNotMatch(JSON.stringify(e.sent), /next steps|updated plan/);
  const files = e.document.all.map(node => node.download).filter(Boolean);
  assert.equal(files.find(name => name.endsWith('_chat.html')).split('_chat')[0],
    files.find(name => name.endsWith('_full.mkv')).split('_full')[0]);
  const video = [...e.urls.values()].find(blob => blob.type === 'video/x-matroska');
  assert.match(Buffer.from(await video.arrayBuffer()).toString(), /S_TEXT\/ASS.*Maya Rao/s);
});

test('captures the first confirmed message in an empty chat beside another composer', async () => {
  const e = environment();
  const chat = meetChat(e);
  const session = await start(e, true);
  const confirm = chat.add('first', 'Maya', 'First test message', true);
  await e.time.advance(500);
  confirm();
  await e.time.advance(500);
  await e.command('STOP_RECORDING');
  await e.page('RECORDING_STOPPED', session);
  const html = await htmlDownloads(e)[0].text();
  assert.match(html, /Maya<\/strong><time>00:00:01/);
  assert.equal(html.match(/First test message/g).length, 1);
  assert.ok(e.sent.some(message => message.type === 'LOG' && /\(1 message\)/.test(message.payload.text)));
});

test('opted-out and empty recordings produce no chat file', async () => {
  const e = environment();
  const chat = meetChat(e);
  const optedOut = await start(e);
  chat.add('opted-out', 'Maya', 'Recorder preference was off');
  await e.time.advance(500);
  await e.page('RECORDING_STOPPED', optedOut);
  assert.equal(htmlDownloads(e).length, 0);
  const empty = await start(e, true);
  await e.page('RECORDING_STOPPED', empty);
  assert.equal(htmlDownloads(e).length, 0);
  assert.ok(e.sent.some(message => message.type === 'LOG' && /No chat messages captured/.test(message.payload.text)));
});

test('strips row controls while preserving literal chat text and only attributing proven self messages', async () => {
  const e = environment();
  const chat = meetChat(e);
  chat.account('Local Name', 'https://lh3.googleusercontent.com/local');
  const session = await start(e, true);
  chat.add('mine', null, 'Pin message is my literal text', false, null, { label: 'Pin message', self: true });
  chat.add('unresolved', null, 'Someone else', false, null, { label: 'Pin message' });
  await e.time.advance(500);
  await e.command('STOP_RECORDING');
  e.seed(session.recordingId);
  await e.page('RECORDING_STOPPED', session);

  const html = await htmlDownloads(e)[0].text();
  assert.match(html, /local"><strong>Local Name<\/strong>.*Pin message is my literal text/);
  assert.match(html, /Unknown sender<\/strong>.*Someone else/);
  assert.equal((html.match(/Pin message/g) || []).length, 1);
  const video = [...e.urls.values()].find(blob => blob.type === 'video/x-matroska');
  const bytes = Buffer.from(await video.arrayBuffer()).toString();
  assert.match(bytes, /Local Name.*Pin message is my literal text/);
  assert.equal((bytes.match(/Pin message/g) || []).length, 1);
});

test('backfills a classic grouped sender and embeds a timed profile drawing in the MKV', async () => {
  const e = environment();
  const chat = meetChat(e);
  e.context.Image = class {
    naturalWidth = 32;
    naturalHeight = 32;
    set src(value) { this.onload(); }
  };
  const create = e.document.document.createElement;
  e.document.document.createElement = tag => tag === 'canvas' ? {
    getContext: () => ({
      drawImage() {},
      getImageData: () => ({ data: new Uint8Array(20 * 20 * 4).fill(255) }),
    }),
  } : create(tag);
  const session = await start(e, true);
  const header = { avatar: 'https://lh3.googleusercontent.com/maya' };
  chat.add('first', null, 'First line\nSecond line\nThird line\nFourth line', false, null, null, header);
  await e.time.advance(500);
  header.name = 'Maya Rao';
  await e.time.advance(500);
  await e.command('STOP_RECORDING');
  e.seed(session.recordingId);
  await e.page('RECORDING_STOPPED', session);

  const html = await htmlDownloads(e)[0].text();
  assert.match(html, /maya"><strong>Maya Rao<\/strong>/);
  assert.match(html, /Fourth line/);
  const video = [...e.urls.values()].find(blob => blob.type === 'video/x-matroska');
  const bytes = Buffer.from(await video.arrayBuffer()).toString();
  assert.match(bytes, /Maya Rao.*Third line…/);
  assert.match(bytes, /\\pos\(51,638\).*\\p1/);
  assert.doesNotMatch(bytes, /Fourth line|Unknown sender/);
});

test('includes the People panel photo discovered at stop when it finishes loading during export', async () => {
  const e = environment();
  const chat = meetChat(e);
  let photo;
  e.context.Image = class {
    naturalWidth = 32;
    naturalHeight = 32;
    set src(url) { photo = this; this.url = url; }
  };
  const create = e.document.document.createElement;
  e.document.document.createElement = tag => tag === 'canvas' ? {
    getContext: () => ({
      drawImage() {},
      getImageData: () => ({ data: new Uint8Array(20 * 20 * 4).fill(255) }),
    }),
  } : create(tag);
  const session = await start(e, true);
  chat.add('first', 'Maya Rao', 'See you in class', false, 'maya');
  await e.time.advance(500);
  chat.close();
  chat.personRow('maya', 'Maya Rao', 'https://lh3.googleusercontent.com/maya');
  await e.command('STOP_RECORDING');
  e.seed(session.recordingId);
  const saving = e.page('RECORDING_STOPPED', session);
  assert.equal(photo.url, 'https://lh3.googleusercontent.com/maya');
  photo.onload();
  await saving;
  const video = [...e.urls.values()].find(blob => blob.type === 'video/x-matroska');
  assert.match(Buffer.from(await video.arrayBuffer()).toString(), /\\pos\(51,638\).*\\p1/);
});

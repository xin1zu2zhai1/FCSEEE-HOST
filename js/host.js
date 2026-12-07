// ホスト（進行役）の画面：ルームを作る → チームの参加・練習のあいさつ・つながりを見る。
//
// ホストはルームの記録の正本を持つ（この端末に保存し、日をまたいでも続けられる）。
// 変わるたびと1分ごとに、進行状態（state）を全員へ送る（保持つき）。
// チーム端末の名乗り（hello）と遺言（bye）から、どのチームがつながっているかを数える。

import { resolveBrokers } from '../../FCSEEE/shared/brokers.js';
import { RoomLink, loadMqtt } from '../../FCSEEE/shared/link.js';
import { newId, generateCode, slotOfOutTopic } from '../../FCSEEE/shared/protocol.js';
import { Presence } from '../../FCSEEE/shared/presence.js';
import { createStore } from '../../FCSEEE/shared/storage.js';
import { keepAwake, onVisible } from '../../FCSEEE/shared/device.js';
import { PROTOCOL_VERSION } from '../../FCSEEE/shared/version.js';
import {
  newRoom, isExpired, claimSlot, approveSwap, denySwap, releaseSlot, recordGreet, recordLeave,
  summarize, publicState, slotLabel, shortDevice, TEAMS, MAX_GROUPS,
  PRESENCE_TTL_MS, STATE_INTERVAL_MS, CODE_CHECK_MS, CODE_TRIES,
} from '../../FCSEEE/shared/lobby.js';
import { qrSvg, joinUrl } from '../../FCSEEE/shared/qr.js';
import { el, $, fmtTime, fmtDate, serverMeter, spacedCode } from '../../FCSEEE/shared/ui.js';

window.__fcseeeHost = true;

const store = createStore('fcseee-host');
const SCREENS = ['screen-boot', 'screen-setup', 'screen-room'];
const RECENT_KEEP = 50;

const app = {
  mqtt: null,
  brokers: resolveBrokers(),
  inst: newId(),
  link: null,
  room: null,
  presence: new Presence(PRESENCE_TTL_MS),
  mismatch: new Map(), // inst → 版
  summary: null,
  summaryKey: '',
  timers: [],
  publishTimer: null,
  prevOnline: new Set(),
  otherHostAt: 0,
  awake: null,
  closing: false, // ルームを閉じている間は、進行状態を送らない（保持データが戻ってしまうため）
};

function errText(err) {
  return String(err && err.message ? err.message : err);
}

function showScreen(id) {
  for (const s of SCREENS) $(s).hidden = s !== id;
}

function save() {
  if (app.room) store.set('room', app.room);
}

function rememberCode(code) {
  const recent = store.get('recentCodes', []);
  store.set('recentCodes', [...recent.filter((c) => c !== code), code].slice(-RECENT_KEEP));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 接続 -----------------------------------------------------------------

async function makeLink(code) {
  const link = new RoomLink({ mqtt: app.mqtt, brokers: app.brokers, from: 'host', clientIdPrefix: 'fcseee_host' });
  await link.open(code, { will: { type: 'bye', body: { inst: app.inst, role: 'host' } } });
  link.addEventListener('status', () => renderStatus(link));
  return link;
}

// 参加番号を決める：ほかで使われていない（保持された進行状態がない）番号を選ぶ。
async function allocateRoom(groups) {
  const recent = store.get('recentCodes', []);
  for (let i = 0; i < CODE_TRIES; i += 1) {
    const code = generateCode(recent);
    recent.push(code);
    const link = await makeLink(code);
    let used = false;
    link.addEventListener('raw', (e) => { if (e.detail.topic === link.t.state) used = true; });
    link.subscribe(link.t.state);
    link.start();
    if (!(await link.waitOnline(12000))) {
      link.stop();
      throw new Error('通信サーバーにつながりません。ネットワークを確かめるか、接続テストで原因を調べてください。');
    }
    await wait(CODE_CHECK_MS);
    if (!used) {
      rememberCode(code);
      return { link, room: newRoom({ code, groups }) };
    }
    link.stop();
  }
  throw new Error('使える参加番号が見つかりませんでした。もう一度ためしてください。');
}

function startRoom(link, room) {
  app.link = link;
  app.room = room;
  app.presence = new Presence(PRESENCE_TTL_MS);
  app.mismatch = new Map();
  app.prevOnline = new Set();
  app.summaryKey = '';
  app.closing = false;
  save();
  link.addEventListener('status', onStatus);
  link.addEventListener('envelope', onEnvelope);
  link.subscribe(link.t.state);
  link.subscribe(link.t.presence);
  link.subscribe(link.t.outAll);
  link.start(); // 番号を決めるときに始めていれば、何もしない
  onStatus({ detail: link.statuses() }); // すでにつながっている分
  app.timers.push(setInterval(sweep, 5000));
  app.timers.push(setInterval(() => publishState(), STATE_INTERVAL_MS));
  if (!app.awake) app.awake = keepAwake();
  showScreen('screen-room');
  renderRoom();
}

function stopRoom() {
  for (const t of app.timers) clearInterval(t);
  app.timers = [];
  clearTimeout(app.publishTimer);
  if (app.link) app.link.stop();
  app.link = null;
  app.room = null;
}

function onStatus(e) {
  const now = new Set(e.detail.filter((s) => s.state === 'online').map((s) => s.id));
  let added = false;
  for (const id of now) if (!app.prevOnline.has(id)) added = true;
  for (const id of app.prevOnline) if (!now.has(id)) app.presence.dropBroker(id);
  app.prevOnline = now;
  if (added) {
    // つながったら、最新の進行状態を置き直して、全員に名乗り直しを頼む。
    schedulePublish(300);
    setTimeout(() => sendRollcall(), 400);
  }
}

function onEnvelope(e) {
  const { topic, env, retain, brokerId, first, mismatch } = e.detail;
  const t = app.link.t;
  const room = app.room;
  if (!room) return;

  if (topic === t.presence) {
    const b = env.body || {};
    if (typeof b.inst !== 'string') return;
    if (env.type === 'hello') {
      const info = {
        role: ['team', 'viewer', 'idle'].includes(b.role) ? b.role : 'idle',
        slot: typeof b.slot === 'string' ? b.slot : null,
        device: typeof b.device === 'string' ? b.device : null,
        req: typeof b.req === 'string' ? b.req : null,
        v: env.v,
      };
      const known = app.presence.get(b.inst);
      const before = known ? JSON.stringify(known.info) : '';
      const wasOnline = app.presence.isOnline(b.inst);
      app.presence.seen(b.inst, brokerId, info);
      if (mismatch) app.mismatch.set(b.inst, env.v);
      else app.mismatch.delete(b.inst);
      if (!first) return;
      let assigned = false;
      if (!mismatch && info.role === 'team' && b.want && info.slot) {
        assigned = claimSlot(room, info.slot, info.device) === 'assigned';
        if (assigned) save();
      }
      // 新しくつながった端末や、様子が変わった端末には、すぐ進行状態を送る
      // （担当になれたことと、ホストが見えていることを伝える）。
      if (!wasOnline || before !== JSON.stringify(info) || assigned) schedulePublish(300);
      sweep();
      if (assigned) renderRoom();
    } else if (env.type === 'bye') {
      app.presence.bye(b.inst, brokerId);
      sweep();
    }
    return;
  }

  if (topic === t.state) {
    // 自分以外のホストが同じルームを動かしていないか（同じ番号のホスト画面を2つ開いた、など）
    if (!retain && first && env.body && env.body.host && env.body.host !== app.inst) {
      app.otherHostAt = Date.now();
      renderBanner();
    }
    return;
  }

  const slot = slotOfOutTopic(t.base, topic);
  if (!slot || !first || mismatch) return;
  const b = env.body || {};
  let changed = false;
  if (env.type === 'greet') changed = recordGreet(room, slot, b.device, env);
  else if (env.type === 'leave') changed = recordLeave(room, slot, b.device);
  if (changed) {
    save();
    schedulePublish(100);
    renderRoom();
  }
}

// つながりの様子をまとめ直し、変わっていれば画面と進行状態を更新する。
function sweep() {
  if (!app.room) return;
  app.presence.prune();
  const summary = summarize(app.room, app.presence.online());
  const key = JSON.stringify(summary);
  app.summary = summary;
  if (key !== app.summaryKey) {
    app.summaryKey = key;
    schedulePublish(300);
    renderRoom();
  }
}

function schedulePublish(delay = 300) {
  clearTimeout(app.publishTimer);
  app.publishTimer = setTimeout(() => publishState(), delay);
}

async function publishState() {
  const link = app.link;
  if (!link || !app.room || app.closing || link.onlineCount === 0) return;
  const summary = app.summary || summarize(app.room, app.presence.online());
  const body = { ...publicState(app.room, summary), host: app.inst };
  try {
    const { bytes } = await link.pack(link.t.state, 'state', body);
    if (app.closing || app.link !== link) return; // 暗号化している間に閉じられた
    link.sendBytes(link.t.state, bytes, { retain: true });
  } catch { /* 次の送り直しにまかせる */ }
}

async function sendRollcall() {
  const link = app.link;
  if (!link || link.onlineCount === 0) return;
  try {
    await link.send(link.t.presence, 'rollcall', { inst: app.inst });
  } catch { /* 次の機会に */ }
}

// ---- 操作 -----------------------------------------------------------------

function approve(req) {
  const owner = app.room.teams[req.slot].device;
  const msg = owner
    ? `${slotLabel(req.slot)} の担当を、端末 ${shortDevice(owner)} から ${shortDevice(req.device)} に交代しますか？`
    : `${slotLabel(req.slot)} の担当を、端末 ${shortDevice(req.device)} にしますか？`;
  if (!window.confirm(msg)) return;
  approveSwap(app.room, req.slot, req.device);
  save();
  sweep();
  schedulePublish(50);
  renderRoom();
}

function deny(req) {
  denySwap(app.room, req.device, req.req);
  save();
  sweep();
  schedulePublish(50);
  renderRoom();
}

function release(slot) {
  if (!window.confirm(`${slotLabel(slot)} の担当を外して、空きにしますか？\nそのチーム端末は、もう一度チームを選ぶ画面に戻ります。`)) return;
  releaseSlot(app.room, slot);
  save();
  sweep();
  schedulePublish(50);
  renderRoom();
}

async function closeRoom() {
  if (!window.confirm('ルームを閉じますか？\nチーム端末は使えなくなります。この参加番号はもう使えません。')) return;
  const link = app.link;
  $('close-btn').disabled = true;
  app.closing = true;
  for (const t of app.timers) clearInterval(t);
  app.timers = [];
  clearTimeout(app.publishTimer);
  if (link && link.onlineCount > 0) {
    link.clearRetained(link.t.state); // 公開サーバーの保持データを空にする
    await wait(800);
  }
  stopRoom();
  store.remove('room');
  $('close-btn').disabled = false;
  showSetup();
}

// 保存してある前のルームを、続けずに閉じる。
async function closeSaved(saved) {
  if (!window.confirm(`参加番号 ${saved.code} のルームを閉じますか？\nそのルームのチーム端末は使えなくなります。`)) return;
  $('resume-close').disabled = true;
  try {
    const link = await makeLink(saved.code);
    link.start();
    if (await link.waitOnline(10000)) {
      link.clearRetained(link.t.state);
      await wait(800);
    }
    link.stop();
  } catch { /* 閉じられなくても、14日で時間切れになる */ }
  store.remove('room');
  $('resume-close').disabled = false;
  showSetup();
}

// ---- 表示 -----------------------------------------------------------------

function renderStatus(link = app.link) {
  const s = $('status');
  s.replaceChildren();
  if (link) s.append(serverMeter(link.statuses()));
}

function renderBanner() {
  const notes = [];
  if (app.mismatch.size > 0) {
    notes.push(`版のちがう端末が ${app.mismatch.size} 台あります。その端末でページを再読み込みしてください。`
      + `（この画面は通信の版 ${PROTOCOL_VERSION}）`);
  }
  if (Date.now() - app.otherHostAt < 3 * 60 * 1000) {
    notes.push('別の画面でも、このルームのホストが開かれています。ホストの画面は1つだけにしてください。');
  }
  const b = $('banner');
  b.textContent = notes.join(' ');
  b.hidden = notes.length === 0;
}

function joinLink(code) {
  const base = new URL('../FCSEEE/', location.href).toString();
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  return joinUrl(base, code, local ? location.search : '');
}

function slotView(slot) {
  const team = app.room.teams[slot];
  const s = (app.summary && app.summary.teams[slot]) || { online: false, viewers: 0 };
  const name = el('span', { class: 'name' }, `チーム${slot.slice(-1)}`);
  let conn;
  if (!team.device) conn = el('span', { class: 'tag wait' }, '－ まだ参加していない');
  else if (s.online) conn = el('span', { class: 'tag ok' }, `○ つながっている（端末 ${shortDevice(team.device)}）`);
  else conn = el('span', { class: 'tag bad' }, `× 切れている（端末 ${shortDevice(team.device)}）`);
  const greet = team.greet
    ? el('span', { class: 'tag ok' }, `あいさつ ✓ ${fmtTime(team.greet.at)} 「${team.greet.text}」`)
    : (team.device ? el('span', { class: 'tag wait' }, 'あいさつ まだ') : null);
  const viewers = s.viewers > 0 ? el('span', { class: 'tag wait' }, `見るだけ ${s.viewers}台`) : null;
  const actions = team.device
    ? el('button', { type: 'button', class: 'secondary', onclick: () => release(slot) }, '外す')
    : null;
  return el('div', { class: 'slot', 'data-slot': slot },
    el('div', { class: 'line' }, name, conn),
    el('div', { class: 'line' }, greet, viewers, actions));
}

function renderRoom() {
  const room = app.room;
  if (!room) return;
  $('room-code').textContent = spacedCode(room.code);
  const url = joinLink(room.code);
  const a = $('join-url');
  if (a.href !== url) {
    a.href = url;
    a.textContent = url;
    $('qr').innerHTML = qrSvg(url); // 自分で作った SVG（英数字のアドレスだけを含む）
  }

  const slots = Object.keys(room.teams);
  const joined = slots.filter((s) => room.teams[s].device).length;
  const online = slots.filter((s) => app.summary && app.summary.teams[s]?.online).length;
  const greeted = slots.filter((s) => room.teams[s].greet).length;
  const idle = app.summary ? app.summary.idle : 0;
  $('counts').textContent = `参加 ${joined}/${slots.length} チーム ・ つながっている ${online} ・ あいさつ ${greeted}/${slots.length}`
    + (idle > 0 ? ` ・ チームを選んでいる端末 ${idle}台` : '');

  const reqs = app.summary ? app.summary.requests : [];
  $('requests-box').hidden = reqs.length === 0;
  const list = $('requests');
  list.replaceChildren();
  for (const r of reqs) {
    const owner = room.teams[r.slot].device;
    const text = owner
      ? `${slotLabel(r.slot)} に、別の端末（${shortDevice(r.device)}）が入ろうとしています。いまの担当は端末 ${shortDevice(owner)} です。`
      : `${slotLabel(r.slot)} に、端末（${shortDevice(r.device)}）が入ろうとしています。`;
    list.append(el('li', { 'data-slot': r.slot },
      text, ' ',
      el('button', { type: 'button', onclick: () => approve(r) }, '交代を許可'), ' ',
      el('button', { type: 'button', class: 'secondary', onclick: () => deny(r) }, '断る')));
  }

  const grid = $('groups-grid');
  grid.replaceChildren();
  for (let g = 1; g <= room.groups; g += 1) {
    grid.append(el('div', { class: 'group' },
      el('h3', {}, `グループ${g}`),
      ...TEAMS.map((t) => slotView(`g${g}${t}`))));
  }
  renderBanner();
}

function showSetup() {
  showScreen('screen-setup');
  const saved = store.get('room');
  const ok = saved && typeof saved.code === 'string' && saved.teams && !isExpired(saved);
  $('resume').hidden = !ok;
  if (ok) {
    const joined = Object.values(saved.teams).filter((t) => t.device).length;
    $('resume-text').textContent = `参加番号 ${saved.code}（${fmtDate(saved.createdAt)}に作成、${saved.groups}グループ、参加 ${joined}チーム）`;
    $('resume-btn').onclick = () => resume(saved);
    $('resume-close').onclick = () => closeSaved(saved);
  } else if (saved) {
    store.remove('room'); // 時間切れ
  }
  $('setup-status').textContent = '';
  $('create-btn').disabled = false;
}

async function resume(saved) {
  $('resume-btn').disabled = true;
  try {
    const link = await makeLink(saved.code);
    startRoom(link, saved);
  } catch (err) {
    $('setup-status').textContent = errText(err);
  } finally {
    $('resume-btn').disabled = false;
  }
}

async function create(groups) {
  const saved = store.get('room');
  if (saved && !isExpired(saved)
    && !window.confirm(`前のルーム（参加番号 ${saved.code}）の記録は、この端末から消えます。新しいルームを作りますか？`)) return;
  $('create-btn').disabled = true;
  $('setup-status').textContent = '参加番号を決めています…';
  try {
    const { link, room } = await allocateRoom(groups);
    startRoom(link, room);
  } catch (err) {
    $('setup-status').textContent = errText(err);
    $('create-btn').disabled = false;
  }
}

// ---- はじめ -----------------------------------------------------------------

async function boot() {
  $('ver').textContent = `通信の版 ${PROTOCOL_VERSION}`;
  const sel = $('groups');
  for (let g = 1; g <= MAX_GROUPS; g += 1) {
    sel.append(el('option', { value: String(g), selected: g === 4 }, `${g}グループ（${g * 2}チーム）`));
  }
  $('setup-form').addEventListener('submit', (e) => {
    e.preventDefault();
    create(Number(sel.value));
  });
  $('close-btn').addEventListener('click', () => { closeRoom(); });
  onVisible(() => {
    if (!app.link) return;
    app.link.nudge();
    schedulePublish(500);
    setTimeout(() => sendRollcall(), 700);
  });

  if (!(globalThis.crypto && globalThis.crypto.subtle)) {
    $('boot-text').textContent = 'この画面では使えません。アドレスが https:// で始まるページで開いてください。';
    return;
  }
  try {
    app.mqtt = await loadMqtt();
  } catch (err) {
    $('boot-text').textContent = `通信の部品を読み込めませんでした。ページを再読み込みしてください。（${errText(err)}）`;
    return;
  }
  showSetup();
}

boot();

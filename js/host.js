// ホスト（進行役）の画面：ルームを作る → チームの参加・練習のあいさつ・つながりを見る → 設定フェーズ。
//
// ホストはルームの記録の正本を持つ（この端末に保存し、日をまたいでも続けられる）。
// 変わるたびと1分ごとに、進行状態（state）を全員へ送る（保持つき）。
// チーム端末の名乗り（hello）と遺言（bye）から、どのチームがつながっているかを数える。
// 設定フェーズでは、チームごとの設定（カード・設定シート・絵）を記録し、
// チームごとの宛先（mine・art）に保持つきで送り返す。名乗りの「持っているもの」が古ければ送り直す。
// 接近・接触フェーズでは、時間を進め、決まった通信をステップの終わりに相手の受信箱（inbox/{n}）へ配る。
// ネタばれタイムでは、グループの記録をグループの宛先（reveal、絵は reveal/art/{番号}）へ送る。
// 画面は js/hostplay.js。記録の印刷は print.html（この端末に保存した記録を読むだけ）。

import { resolveBrokers } from '../../FCSEEE/shared/brokers.js';
import { RoomLink, loadMqtt } from '../../FCSEEE/shared/link.js';
import { newId, generateCode, slotOfOutTopic, parseSlot, ART_KINDS } from '../../FCSEEE/shared/protocol.js';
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
import {
  startSetting, undoSetting, endSetting, reopenSetting, hasProgress, unfinished, approveReroll, denyReroll,
  reviewOk, reviewRedo, recordPick, recordReroll, recordSheet, recordArt, recordSubmit, recordWithdraw,
  missingFor, progress, stage12Complete, fieldsFor, sheetValue, settingLabel,
  PHASE_LABELS, REVIEW_LABELS, STAGES, DEFAULT_SETTING, REVIEW_NOTE_MAX,
} from '../../FCSEEE/shared/setting.js';
import { SCENARIOS, ATTRIBUTE_MODES } from '../../FCSEEE/shared/deal.js';
import { isValidDrawing } from '../../FCSEEE/shared/drawing.js';
import { cardEl, cardName, artThumb } from '../../FCSEEE/shared/cardview.js';
import {
  publicPlay, minePayload, inboxPayload, missingInbox, recordSend, recordNote, recordChoice, timeUp, advance, STATE_TICK_MS,
} from '../../FCSEEE/shared/approach.js';
import { revealPayload, missingReveal, artIdsOf, artRefOf } from '../../FCSEEE/shared/reveal.js';
import { hostPlayInit, renderPlayControls, renderClock, playLine, playDetail } from './hostplay.js';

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
  art: {}, // チームの絵 slot → { ship: { rev, data }, alien: { rev, data } }（記録とは別に保存する）
  slotTimers: new Map(), // チームごとの宛先へ送る予定
  detailSlot: null, // くわしく見ているチーム
  sendArt: new Map(), // 通信につけた絵 'slot:step' → data（この端末に保存したものを読んだ分）
  lastStateAt: 0, // 最後に進行状態を送った時刻（時間が動いている間は5秒ごとに送る）
  revealSent: 0, // 最後に送ったネタばれタイムの記録の版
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

// 絵は大きいので、ルームの記録とは別のキーに保存する。
function artKey(code, slot, kind) {
  return `art:${code}:${slot}:${kind}`;
}

function loadArt(room) {
  app.art = {};
  for (const [slot, team] of Object.entries(room.teams)) {
    if (!team.setup) continue;
    for (const kind of ART_KINDS) {
      const a = store.get(artKey(room.code, slot, kind));
      if (a && a.rev === team.setup.art[kind].rev && isValidDrawing(a.data)) {
        (app.art[slot] ||= {})[kind] = { rev: a.rev, data: a.data };
      }
    }
  }
}

function saveArt(slot, kind, rev, data) {
  (app.art[slot] ||= {})[kind] = { rev, data };
  store.set(artKey(app.room.code, slot, kind), { rev, data });
}

function removeArt(code) {
  for (const k of store.keys()) if (k.startsWith(`art:${code}:`)) store.remove(k);
  removeSendArt(code);
}

// 通信につけた絵（ステップごと）。
function sendArtKey(code, slot, step) {
  return `sendart:${code}:${slot}:${step}`;
}

function saveSendArt(slot, step, data) {
  app.sendArt.set(`${slot}:${step}`, data);
  store.set(sendArtKey(app.room.code, slot, step), data);
}

function sendArtOf(slot, step) {
  if (!app.room) return null;
  const k = `${slot}:${step}`;
  if (!app.sendArt.has(k)) {
    const d = store.get(sendArtKey(app.room.code, slot, step));
    app.sendArt.set(k, isValidDrawing(d) ? d : null);
  }
  return app.sendArt.get(k);
}

function removeSendArt(code) {
  for (const k of store.keys()) if (k.startsWith(`sendart:${code}:`)) store.remove(k);
  app.sendArt = new Map();
}

// 受信箱の絵：設定の絵（相手の宇宙船・姿）か、通信につけた絵
function inboxArt(ref) {
  if (ref.send) return sendArtOf(ref.send, ref.step);
  const a = app.art[ref.setting] && app.art[ref.setting][ref.kind];
  const s = app.room.teams[ref.setting] && app.room.teams[ref.setting].setup;
  return a && s && a.rev === s.art[ref.kind].rev ? a.data : null;
}

// 受信箱の保持データを消す。list … [{ slot, count }]
function clearInboxes(link, list) {
  for (const { slot, count } of list) {
    const p = parseSlot(slot);
    for (let n = 1; n <= count; n += 1) link.clearRetained(link.t.inbox(p.g, p.t, n));
  }
}

// チームごとの宛先（mine・絵・受信箱）と、グループの宛先（ネタばれタイムの記録）の保持データを消す。
function clearSlotRetained(link, room) {
  for (const [slot, team] of Object.entries(room.teams)) {
    if (!team.setup) continue;
    const p = parseSlot(slot);
    link.clearRetained(link.t.mine(p.g, p.t));
    for (const kind of ART_KINDS) link.clearRetained(link.t.art(p.g, p.t, kind));
    if (team.play) clearInboxes(link, [{ slot, count: team.play.inbox.length }]);
  }
  if (room.play && room.play.revealRev) clearReveal(link, room);
}

// ネタばれタイムの記録と絵の保持データを消す。
function clearReveal(link, room) {
  for (let g = 1; g <= room.groups; g += 1) {
    link.clearRetained(link.t.reveal(g));
    for (const id of artIdsOf(room, g)) link.clearRetained(link.t.revealArt(g, id));
  }
}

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
  app.revealSent = room.phase === 'reveal' && room.play ? room.play.revealRev : 0; // チーム端末は名乗りで足りない分を頼む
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
  app.timers.push(setInterval(() => playTick(), 1000));
  if (!app.awake) app.awake = keepAwake();
  showScreen('screen-room');
  resumePlay();
  renderRoom();
}

// ホストが閉じていた間に時間切れになっていたら、そのステップを届けて、次のステップは止めたまま始める。
function resumePlay() {
  const room = app.room;
  if (room.phase === 'approach' && timeUp(room)) {
    const items = advance(room, Date.now(), { running: false });
    if (items) afterPlayChange({ items });
  }
}

// 1秒ごと：時間切れなら届けて次へ。時間が動いている間は、5秒ごとに進行状態（残り時間）を送る。
function playTick() {
  const room = app.room;
  if (!room || !room.play || !room.play.timer) return;
  if (room.phase === 'approach' && timeUp(room)) {
    const items = advance(room);
    if (items) afterPlayChange({ items });
    return;
  }
  if (room.play.timer.running && Date.now() - app.lastStateAt >= STATE_TICK_MS) schedulePublish(0);
  renderClock();
}

// 接近・接触フェーズ・ネタばれタイムの記録が変わったあと：保存して、受信箱・mine・記録・進行状態を送り、画面を書き直す。
//   items … 新しく受信箱に入ったもの [{ slot, n }]　cleared … 消した受信箱 [{ slot, count }]
//   reveal … 'start' ならネタばれタイムの記録と絵を全部送る　revealCleared … ネタばれタイムをやめた
function afterPlayChange({ items = [], cleared = null, reveal = null, revealCleared = false } = {}) {
  const room = app.room;
  save();
  if (cleared) {
    clearSlotTimers();
    if (app.link && app.link.onlineCount > 0) clearInboxes(app.link, cleared);
    removeSendArt(room.code);
  }
  if (revealCleared) {
    clearGroupTimers();
    if (app.link && app.link.onlineCount > 0) clearReveal(app.link, room);
    app.revealSent = 0;
  }
  for (const { slot, n } of items) scheduleSlot(slot, `inbox:${n}`, 40);
  // 記録の版が変わったら（始めた・会議のアドレスや問いを変えた・終えた）、全グループに送る
  if (room.phase === 'reveal' && room.play.revealRev !== app.revealSent) {
    app.revealSent = room.play.revealRev;
    for (let g = 1; g <= room.groups; g += 1) {
      scheduleGroup(g, 'reveal', 80);
      if (reveal === 'start') artIdsOf(room, g).forEach((id, i) => scheduleGroup(g, `art:${id}`, 300 + i * 120));
    }
  }
  scheduleAllMine(60); // 進行状態とほぼ同時に（チーム端末の「受け取っています」を短くする）
  schedulePublish(50);
  renderRoom();
}

function stopRoom() {
  for (const t of app.timers) clearInterval(t);
  app.timers = [];
  clearTimeout(app.publishTimer);
  clearSlotTimers();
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
      // 設定フェーズ：チームの宛先の、足りないものを送り直す（保持をしないサーバーや、端末の交代のため）
      const team = info.slot ? room.teams[info.slot] : null;
      if (!mismatch && team && team.setup && room.phase !== 'lobby'
        && (info.role === 'viewer' || (info.role === 'team' && team.device === info.device))) {
        const need = missingFor(room, info.slot, b.have);
        if (need.mine) scheduleSlot(info.slot, 'mine', 300);
        for (const kind of need.art) scheduleSlot(info.slot, kind, 600);
        if (team.play) {
          const have = b.have && typeof b.have === 'object' ? b.have.inbox : 0;
          for (const n of missingInbox(room, info.slot, have)) scheduleSlot(info.slot, `inbox:${n}`, 500);
        }
        // ネタばれタイム：グループの記録と絵の、足りないもの
        if (team.play && room.phase === 'reveal') {
          const { g } = parseSlot(info.slot);
          const need = missingReveal(room, g, b.have && typeof b.have === 'object' ? b.have.reveal : null);
          if (need.reveal) scheduleGroup(g, 'reveal', 400);
          need.arts.forEach((id, i) => scheduleGroup(g, `art:${id}`, 700 + i * 120));
        }
      }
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
    return;
  }
  // 設定フェーズ
  let result = 'invalid';
  switch (env.type) {
    case 'pick': result = recordPick(room, slot, b.device, b); break;
    case 'reroll': result = recordReroll(room, slot, b.device, b); break;
    case 'sheet': result = recordSheet(room, slot, b.device, b); break;
    case 'submit': result = recordSubmit(room, slot, b.device, b); break;
    case 'withdraw': result = recordWithdraw(room, slot, b.device, b); break;
    case 'art': {
      const r = recordArt(room, slot, b.device, b);
      result = r.result;
      if (result === 'changed') {
        saveArt(slot, b.kind, b.rev, r.data);
        scheduleSlot(slot, b.kind, 100);
      }
      break;
    }
    // 接近・接触フェーズ（やり直す前の接近フェーズのものは受け取らない）
    case 'send': {
      if (!room.play || b.playId !== room.play.id) { result = room.play ? 'stale' : 'invalid'; break; }
      const r = recordSend(room, slot, b.device, b);
      result = r.result;
      if (result === 'changed' && r.art) saveSendArt(slot, room.play.step, r.art);
      break;
    }
    case 'note':
      result = room.play && b.playId === room.play.id ? recordNote(room, slot, b.device, b) : 'stale';
      break;
    case 'choice':
      result = room.play && b.playId === room.play.id ? recordChoice(room, slot, b.device, b) : 'stale';
      break;
    default:
  }
  if (result === 'changed') {
    save();
    scheduleSlot(slot, 'mine', 150);
    renderRoom();
  } else if (result === 'stale') {
    // 届いたことがチーム端末に伝わっていない。いまの記録を送り直す
    scheduleSlot(slot, 'mine', 800);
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
  const body = { ...publicState(app.room, summary), play: publicPlay(app.room), host: app.inst };
  app.lastStateAt = Date.now();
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

// チームごとの宛先へ送る予定を立てる。what … 'mine' | 'ship' | 'alien' | 'inbox:{n}'
function scheduleSlot(slot, what, delay = 300) {
  const key = `${slot}:${what}`;
  if (app.slotTimers.has(key)) return; // すでに予定がある（その時点の最新を送る）
  app.slotTimers.set(key, setTimeout(() => {
    app.slotTimers.delete(key);
    if (what === 'mine') publishMine(slot);
    else if (what.startsWith('inbox:')) publishInbox(slot, Number(what.slice(6)));
    else publishArt(slot, what);
  }, delay));
}

// グループの宛先（ネタばれタイム）へ送る予定を立てる。what … 'reveal' | 'art:{番号}'
function scheduleGroup(g, what, delay = 300) {
  const key = `grp${g}:${what}`;
  if (app.slotTimers.has(key)) return;
  app.slotTimers.set(key, setTimeout(() => {
    app.slotTimers.delete(key);
    if (what === 'reveal') publishReveal(g);
    else publishRevealArt(g, what.slice(4));
  }, delay));
}

function clearGroupTimers() {
  for (const [key, t] of app.slotTimers) {
    if (key.startsWith('grp')) { clearTimeout(t); app.slotTimers.delete(key); }
  }
}

function scheduleAllMine(delay = 200) {
  for (const [slot, team] of Object.entries(app.room.teams)) if (team.setup) scheduleSlot(slot, 'mine', delay);
}

function clearSlotTimers() {
  for (const t of app.slotTimers.values()) clearTimeout(t);
  app.slotTimers.clear();
}

async function publishRetained(topic, type, body) {
  const link = app.link;
  if (!link || app.closing || link.onlineCount === 0) return;
  try {
    const { bytes } = await link.pack(topic, type, body);
    if (app.closing || app.link !== link) return;
    link.sendBytes(topic, bytes, { retain: true });
  } catch { /* 次の送り直しにまかせる */ }
}

function publishMine(slot) {
  if (!app.room || !app.link) return;
  const body = minePayload(app.room, slot);
  const p = parseSlot(slot);
  if (body && p) publishRetained(app.link.t.mine(p.g, p.t), 'mine', body);
}

function publishArt(slot, kind) {
  if (!app.room || !app.link) return;
  const team = app.room.teams[slot];
  const a = app.art[slot] && app.art[slot][kind];
  const p = parseSlot(slot);
  if (!team || !team.setup || !a || !p || a.rev !== team.setup.art[kind].rev) return;
  publishRetained(app.link.t.art(p.g, p.t, kind), 'art', { kind, slot, dealId: app.room.dealId, rev: a.rev, data: a.data });
}

function publishInbox(slot, n) {
  if (!app.room || !app.link) return;
  const body = inboxPayload(app.room, slot, n, inboxArt);
  const p = parseSlot(slot);
  if (body && p) publishRetained(app.link.t.inbox(p.g, p.t, n), 'inbox', body);
}

function publishReveal(g) {
  if (!app.room || !app.link) return;
  const body = revealPayload(app.room, g);
  if (body) publishRetained(app.link.t.reveal(g), 'reveal', body);
}

function publishRevealArt(g, id) {
  const room = app.room;
  if (!room || !app.link || room.phase !== 'reveal' || !artIdsOf(room, g).includes(id)) return;
  const data = inboxArt(artRefOf(g, id));
  if (!isValidDrawing(data)) return;
  publishRetained(app.link.t.revealArt(g, id), 'revealart', {
    kind: 'revealart', g, id, dealId: room.dealId, playId: room.play.id, data,
  });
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
  clearSlotTimers();
  const room = app.room;
  if (link && link.onlineCount > 0) {
    link.clearRetained(link.t.state); // 公開サーバーの保持データを空にする
    clearSlotRetained(link, room);
    await wait(800);
  }
  stopRoom();
  removeArt(room.code);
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
      clearSlotRetained(link, saved);
      await wait(800);
    }
    link.stop();
  } catch { /* 閉じられなくても、14日で時間切れになる */ }
  removeArt(saved.code);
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
    el('div', { class: 'line' }, greet, viewers, actions),
    team.setup && !team.play ? settingLine(slot, team.setup) : null,
    team.play ? playLine(slot) : null,
    team.play ? el('div', { class: 'line' }, el('button', { type: 'button', onclick: () => openDetail(slot) }, '見る')) : null);
}

// 設定フェーズの進み具合
function settingLine(slot, s) {
  const p = progress(s);
  const mark = (ok) => (ok ? '✓' : '－');
  const tags = [
    el('span', { class: `tag ${p.picked ? 'ok' : 'wait'}` }, `属性 ${mark(p.picked)}`),
    p.stage1 === null ? null : el('span', { class: `tag ${p.stage1 ? 'ok' : 'wait'}` }, `段階1 ${mark(p.stage1)}`),
    el('span', { class: `tag ${p.stage2 ? 'ok' : 'wait'}` }, `段階2 ${mark(p.stage2)}`),
    el('span', { class: 'tag wait' }, `段階3 ${p.stage3.filled}/${p.stage3.total}`),
  ];
  const r = s.review.status;
  const reviewCls = { none: 'wait', waiting: 'warn', ok: 'ok', redo: 'bad' }[r];
  return el('div', { class: 'line setting-line' }, tags,
    el('span', { class: `tag ${reviewCls}`, 'data-review': r }, r === 'waiting' ? '確認待ち！' : REVIEW_LABELS[r]),
    s.reroll.request ? el('span', { class: 'tag warn' }, '引き直しの申し出') : null,
    el('button', { type: 'button', onclick: () => openDetail(slot) }, '見る'));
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
  renderPhase();
  renderRerolls();
  if (app.detailSlot && $('detail').open) renderDetail(app.detailSlot);
  renderBanner();
}

// ---- 進行（設定フェーズ） -----------------------------------------------------

function renderPhase() {
  const room = app.room;
  $('phase-name').textContent = PHASE_LABELS[room.phase] || room.phase;
  $('phase-setting-label').textContent = settingLabel(room.setting);
  $('setting-form').hidden = room.phase !== 'lobby';
  $('setting-controls').hidden = room.phase !== 'setting';
  $('ready-controls').hidden = room.phase !== 'ready';
  $('home-row').hidden = $('scenario').value !== 'visit';
  if (room.phase === 'lobby') {
    renderPlayControls();
    return;
  }
  const setups = Object.values(room.teams).map((t) => t.setup).filter(Boolean);
  const picked = setups.filter((s) => s.deal.attributes.length > 0).length;
  const waiting = setups.filter((s) => s.review.status === 'waiting').length;
  const ok = setups.filter((s) => s.review.status === 'ok').length;
  $('setting-counts').textContent = `属性を選んだ ${picked}/${setups.length} ・ 確認待ち ${waiting} ・ 確認ずみ ${ok}/${setups.length}`;
  $('undo-setting').hidden = room.phase !== 'setting' || hasProgress(room);
  renderPlayControls();
}

function afterSettingChange({ all = false, slot = null } = {}) {
  save();
  if (all) scheduleAllMine(100);
  if (slot) scheduleSlot(slot, 'mine', 50);
  schedulePublish(50);
  renderRoom();
}

function startSettingPhase() {
  const setting = { scenario: $('scenario').value, home: $('home').value, mode: $('mode').value };
  if (!window.confirm(`カードを配って、設定フェーズを始めますか？\n${settingLabel(setting)}\n`
    + '（だれかが書き始めたあとは、配り直せません）')) return;
  startSetting(app.room, setting);
  app.art = {};
  afterSettingChange({ all: true });
}

async function undoSettingPhase() {
  if (!window.confirm('配ったカードを消して、「参加と練習」にもどしますか？')) return;
  const room = app.room;
  const before = { ...room, teams: Object.fromEntries(Object.entries(room.teams).map(([k, v]) => [k, { ...v }])) };
  if (!undoSetting(room)) {
    window.alert('もう書き始めたチームがあるので、配り直せません。');
    return;
  }
  clearSlotTimers();
  if (app.link && app.link.onlineCount > 0) clearSlotRetained(app.link, before);
  removeArt(room.code);
  app.art = {};
  afterSettingChange();
}

function endSettingPhase() {
  const left = unfinished(app.room);
  const list = left.map((u) => `・${slotLabel(u.slot)}：${u.notes.join('、')}`).join('\n');
  const msg = (left.length ? `まだ終わっていないチームがあります。\n${list}\n\nそれでも` : '')
    + '設定フェーズを終えますか？\n段階1と2（宇宙船と異星人の絵と説明）が確定します。';
  if (!window.confirm(msg)) return;
  endSetting(app.room);
  afterSettingChange({ all: true });
}

function reopenSettingPhase() {
  if (!window.confirm('設定フェーズにもどしますか？\n段階1と2を、もう一度直せるようになります。')) return;
  reopenSetting(app.room);
  afterSettingChange({ all: true });
}

const REROLL_LABELS = { ship: '宇宙船カード', appearance: '外見カード', purpose: '目的カード', attributes: '属性カード（配り直し）' };

function renderRerolls() {
  const room = app.room;
  const reqs = Object.entries(room.teams).filter(([, t]) => t.setup && t.setup.reroll.request);
  $('rerolls-box').hidden = reqs.length === 0;
  const list = $('rerolls');
  list.replaceChildren();
  for (const [slot, team] of reqs) {
    const { kind } = team.setup.reroll.request;
    const current = kind === 'attributes' ? '' : `（いまのカード：${cardName(kind, team.setup.deal[kind])}）`;
    list.append(el('li', { 'data-slot': slot },
      `${slotLabel(slot)} が、${REROLL_LABELS[kind]}の引き直しをたのんでいます${current}。 `,
      el('button', { type: 'button', onclick: () => approveRerollFor(slot) }, '引き直す'), ' ',
      el('button', { type: 'button', class: 'secondary', onclick: () => denyRerollFor(slot) }, '断る')));
  }
}

function approveRerollFor(slot) {
  if (!approveReroll(app.room, slot)) return;
  afterSettingChange({ slot });
}

function denyRerollFor(slot) {
  if (!denyReroll(app.room, slot)) return;
  afterSettingChange({ slot });
}

// ---- チームの設定をくわしく見る・確認する ------------------------------------------

function openDetail(slot) {
  app.detailSlot = slot;
  renderDetail(slot);
  if (!$('detail').open) $('detail').showModal();
}

function renderDetail(slot) {
  const room = app.room;
  const s = room.teams[slot] && room.teams[slot].setup;
  const body = $('detail-body');
  const note = $('redo-note');
  if (note && document.activeElement === note) return; // 書き直しのことばを書いている間は作り直さない
  $('detail-title').textContent = slotLabel(slot);
  if (!s) {
    body.replaceChildren(el('p', {}, 'まだカードを配っていません。'));
    return;
  }
  const d = s.deal;
  const cards = el('div', { class: 'cards' },
    d.ship ? cardEl('ship', d.ship, { hints: false }) : null,
    cardEl('appearance', d.appearance, { hints: false }),
    cardEl('purpose', d.purpose, { hints: false }),
    (d.attributes.length ? d.attributes : []).map((id) => cardEl('attribute', id, { hints: false })));
  const attrNote = d.attributes.length ? null
    : el('p', { class: 'muted' }, `属性カードは選んでいる途中です（配った${d.attributeOffer.length}枚：`
      + `${d.attributeOffer.map((id) => cardName('attribute', id)).join('、')}）`);

  const r = s.review;
  const reviewBox = el('div', { class: 'panel review-panel', 'data-status': r.status },
    el('h3', { style: 'margin-top:0' }, `段階1・2の確認：${REVIEW_LABELS[r.status]}`));
  if (room.phase === 'setting') {
    const complete = stage12Complete(s);
    if (!complete) reviewBox.append(el('p', { class: 'muted' }, '段階1と2（絵と説明）が、まだそろっていません。'));
    const noteInput = el('input', { type: 'text', id: 'redo-note', maxlength: String(REVIEW_NOTE_MAX),
      placeholder: '書き直してほしいこと（チームに伝わります）', 'aria-label': '書き直してほしいこと' });
    reviewBox.append(
      el('p', { class: 'row' },
        el('button', { type: 'button', id: 'review-ok', disabled: !complete || r.status === 'ok',
          onclick: () => { if (reviewOk(app.room, slot)) afterSettingChange({ slot }); } }, 'OK（相手に見せてよい）')),
      el('p', { class: 'row' }, noteInput,
        el('button', { type: 'button', class: 'secondary', id: 'review-redo', disabled: r.status === 'none' || r.status === 'redo',
          onclick: () => {
            if (reviewRedo(app.room, slot, $('redo-note').value || '書き直してください')) afterSettingChange({ slot });
          } }, '書き直してもらう')));
    if (r.status === 'redo' && r.note) reviewBox.append(el('p', { class: 'muted' }, `伝えたこと：「${r.note}」`));
  } else {
    reviewBox.append(el('p', { class: 'muted' }, '設定フェーズが終わったので、段階1と2は確定しています。'));
  }

  const art = app.art[slot] || {};
  const stageBox = (stage) => {
    const box = el('div', { class: 'panel stage' }, el('h3', {}, `段階${stage}　${STAGES[stage].name}`),
      el('p', { class: 'when' }, STAGES[stage].when));
    const kind = { 1: 'ship', 2: 'alien' }[stage];
    if (stage === 1 && !d.ship) {
      box.append(el('p', { class: 'muted' }, '母星で迎える側なので、宇宙船はありません。'));
      return box;
    }
    if (kind) {
      const a = art[kind];
      box.append(el('div', { class: 'art', 'data-art': kind },
        artThumb(a && a.rev === s.art[kind].rev ? a.data : null, kind === 'ship' ? '宇宙船の絵' : '異星人の姿の絵')));
    }
    for (const f of fieldsFor(s).filter((x) => x.stage === stage)) {
      const v = sheetValue(s, f.id);
      box.append(el('div', { class: 'field', 'data-field': f.id },
        el('strong', {}, f.label),
        el('p', { class: v ? 'sheet-text' : 'muted' }, v || '（まだ書いていません）')));
    }
    return box;
  };
  body.replaceChildren(playDetail(slot) || '', cards, attrNote, reviewBox, stageBox(1), stageBox(2), stageBox(3));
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
    loadArt(saved);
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
    if (saved) removeArt(saved.code);
    app.art = {};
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
  for (const sc of Object.values(SCENARIOS)) {
    $('scenario').append(el('option', { value: sc.id, selected: sc.id === DEFAULT_SETTING.scenario }, sc.label));
  }
  for (const m of Object.values(ATTRIBUTE_MODES)) {
    $('mode').append(el('option', { value: m.id, selected: m.id === DEFAULT_SETTING.mode }, m.label));
  }
  $('home').value = DEFAULT_SETTING.home;
  $('scenario').addEventListener('change', () => { $('home-row').hidden = $('scenario').value !== 'visit'; });
  $('setting-form').addEventListener('submit', (e) => {
    e.preventDefault();
    startSettingPhase();
  });
  $('end-setting').addEventListener('click', () => endSettingPhase());
  $('undo-setting').addEventListener('click', () => { undoSettingPhase(); });
  $('reopen-setting').addEventListener('click', () => reopenSettingPhase());
  $('detail-close').addEventListener('click', () => { app.detailSlot = null; $('detail').close(); });
  hostPlayInit({ app, afterPlayChange, sendArtOf });
  $('detail').addEventListener('close', () => { app.detailSlot = null; });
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

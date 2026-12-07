// ホストの「接近フェーズ」「接触フェーズ」「ネタばれタイム」の画面（作る順番の4番目と5番目）。
//
// 決まり（時間割、配達、接触の判定）は FCSEEE/shared/approach.js、ネタばれタイムの記録は FCSEEE/shared/reveal.js にある。
// ここは画面だけを受け持ち、記録が変わったら ctx.afterPlayChange() で保存と送信を host.js にまかせる。

import { el, $ } from '../../FCSEEE/shared/ui.js';
import { slotLabel, TEAMS } from '../../FCSEEE/shared/lobby.js';
import { slotId } from '../../FCSEEE/shared/protocol.js';
import { cardName, artThumb } from '../../FCSEEE/shared/cardview.js';
import {
  PLAY_DEFAULTS, TIME_PRESETS, PATTERNS, ITEM_TYPES, normalizePlaySettings, totalMinutes, ruleFor, ruleText,
  leftMs, pauseTimer, resumeTimer, extendTimer, startApproach, advance, currentStep, undecided, startContact, endContact,
  undoApproach, setMeeting, returnSend, contactLabel,
} from '../../FCSEEE/shared/approach.js';
import { startReveal, endReveal, undoReveal, setQuestions, questionsOf } from '../../FCSEEE/shared/reveal.js';

let ctx = null; // { app, afterPlayChange({ items, cleared, reveal }), sendArtOf(slot, step) }
const MIN = 60 * 1000;

export function hostPlayInit(c) {
  ctx = c;
  const preset = $('time-preset');
  for (const [id, p] of Object.entries(TIME_PRESETS)) preset.append(el('option', { value: id }, p.label));
  preset.append(el('option', { value: 'custom' }, '自分で決める'));
  for (const [id, p] of Object.entries(PATTERNS)) $('pattern').append(el('option', { value: id }, p.label));
  fillForm(PLAY_DEFAULTS, 'original');
  preset.addEventListener('change', () => {
    const p = TIME_PRESETS[preset.value];
    if (p) fillForm({ ...readForm(), ...p }, preset.value);
    updateForm();
  });
  for (const id of ['long-min', 'short-min', 'contact-min', 'reveal-min']) {
    $(id).addEventListener('input', () => { $('time-preset').value = 'custom'; updateForm(); });
  }
  for (const id of ['pattern', 'first', 'turns', 'long-turns', 'notice-turn', 'rule', 'max-chars', 'talk-min']) {
    $(id).addEventListener('input', () => updateForm());
  }
  $('approach-form').addEventListener('submit', (e) => {
    e.preventDefault();
    startApproachPhase();
  });
  $('pause-timer').addEventListener('click', () => togglePause());
  $('extend-timer').addEventListener('click', () => extend());
  $('next-step').addEventListener('click', () => nextStep());
  $('start-contact').addEventListener('click', () => startContactPhase());
  $('end-contact').addEventListener('click', () => endContactPhase());
  $('contact-pause').addEventListener('click', () => togglePause());
  $('contact-extend').addEventListener('click', () => extend());
  for (const id of ['undo-approach', 'undo-contact']) $(id).addEventListener('click', () => undoApproachPhase());
  $('start-reveal').addEventListener('click', () => startRevealPhase());
  $('end-reveal').addEventListener('click', () => endRevealPhase());
  $('reveal-pause').addEventListener('click', () => togglePause());
  $('reveal-extend').addEventListener('click', () => extend());
  $('undo-reveal').addEventListener('click', () => undoRevealPhase());
  $('questions-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveQuestions();
  });
  $('questions').addEventListener('input', () => { $('questions').dataset.dirty = '1'; });
  $('meetings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveMeetings();
  });
  $('meet-same').addEventListener('change', () => { renderMeetings(true); });
  updateForm();
}

const room = () => ctx.app.room;

// ---- 接近フェーズの設定 ------------------------------------------------------------

function fillForm(s, presetId) {
  $('time-preset').value = presetId;
  $('pattern').value = s.pattern;
  $('first').value = s.first;
  $('turns').value = String(s.turns);
  $('long-turns').value = String(s.longTurns);
  $('long-min').value = String(s.longMin);
  $('short-min').value = String(s.shortMin);
  $('notice-turn').value = String(s.noticeTurn);
  $('rule').value = s.rule;
  $('max-chars').value = String(s.maxChars);
  $('contact-min').value = String(s.contactMin);
  $('talk-min').value = String(s.talkMin);
  $('reveal-min').value = String(s.revealMin);
}

function readForm() {
  const n = (id) => Number($(id).value);
  return {
    pattern: $('pattern').value,
    first: $('first').value,
    turns: n('turns'),
    longTurns: n('long-turns'),
    longMin: n('long-min'),
    shortMin: n('short-min'),
    noticeTurn: n('notice-turn'),
    rule: $('rule').value,
    maxChars: n('max-chars'),
    contactMin: n('contact-min'),
    talkMin: n('talk-min'),
    revealMin: n('reveal-min'),
  };
}

function updateForm() {
  const s = normalizePlaySettings(readForm());
  $('first-label').textContent = PATTERNS[s.pattern].firstLabel;
  $('long-row').hidden = s.pattern !== 'simultaneous';
  $('notice-row').hidden = s.pattern !== 'oneSided';
  $('chars-row').hidden = s.rule !== 'B';
  $('rule-text').textContent = ruleText(ruleFor(s));
  const turns = s.pattern === 'simultaneous'
    ? `遠距離${s.longMin}分×${s.longTurns}ターン（同時）＋近距離${s.shortMin}分の交互×${s.turns - s.longTurns}ターン`
    : `${s.shortMin}分の交互×${s.turns}ターン`;
  $('approach-total').textContent = `接近フェーズ 合計${totalMinutes(s)}分（${turns}）・接触フェーズ ${s.contactMin}分・ネタばれタイム ${s.revealMin}分`;
}

function startApproachPhase() {
  const s = normalizePlaySettings(readForm());
  const r = room();
  const missing = Object.entries(r.teams).filter(([, t]) => !t.device).map(([slot]) => slotLabel(slot));
  const msg = `接近フェーズを始めますか？\n${PATTERNS[s.pattern].label}・${s.rule === 'B' ? '制限B' : '制限A'}・合計${totalMinutes(s)}分\n`
    + '始めると、すぐに第1ターンの時間が動きます。'
    + (missing.length ? `\n\nチーム端末がないチーム：${missing.join('、')}（このチームは何も送れません）` : '');
  if (!window.confirm(msg)) return;
  const items = startApproach(r, s);
  if (!items) return;
  ctx.afterPlayChange({ items });
}

// ---- 進行 -----------------------------------------------------------------------

function togglePause() {
  const r = room();
  const ok = r.play.timer.running ? pauseTimer(r) : resumeTimer(r);
  if (ok) ctx.afterPlayChange({});
}

function extend() {
  if (extendTimer(room(), MIN)) ctx.afterPlayChange({});
}

function nextStep() {
  const r = room();
  const left = undecided(r);
  const st = currentStep(r);
  if (!st) return;
  const list = left.map((slot) => `・${slotLabel(slot)}`).join('\n');
  const last = r.play.step + 1 >= r.play.schedule.length;
  const msg = (left.length ? `まだ決めていないチームがあります。\n${list}\n次へ進むと「何も送らない」になります。\n\n` : '')
    + `いまの通信を届けて、${last ? '「接触するか」を選ぶ時間に進み' : '次のステップに進み'}ますか？`;
  if (!window.confirm(msg)) return;
  const items = advance(r);
  if (items) ctx.afterPlayChange({ items });
}

function startContactPhase() {
  const r = room();
  const space = r.setting && r.setting.scenario === 'space';
  const lines = [];
  for (let g = 1; g <= r.groups; g += 1) {
    const ch = (t) => choiceLabel(r.teams[slotId(g, t)].play.choice.value);
    const both = TEAMS.every((t) => r.teams[slotId(g, t)].play.choice.value === 'yes');
    lines.push(`・グループ${g}：A ${ch('A')}／B ${ch('B')}${space ? (both ? ' → 接触' : ' → すれ違い') : ''}`);
  }
  const noUrl = [];
  for (let g = 1; g <= r.groups; g += 1) if (!(r.meetings && r.meetings[g])) noUrl.push(g);
  const msg = `接触フェーズを始めますか？\n${lines.join('\n')}\n`
    + (space ? '' : '（この遭遇状況では、選択にかかわらず全グループが接触します）\n')
    + (noUrl.length ? `\nWeb会議のアドレスがまだないグループ：${noUrl.join('、')}（あとから入れられます）\n` : '')
    + '\n接触するグループには、相手の「異星人の姿」と会議のボタンが出ます。';
  if (!window.confirm(msg)) return;
  const items = startContact(r);
  if (items) ctx.afterPlayChange({ items });
}

function endContactPhase() {
  if (!window.confirm('接触フェーズを終えますか？\n（チームの記録欄は、このあとも書けます）')) return;
  if (endContact(room())) ctx.afterPlayChange({});
}

function undoApproachPhase() {
  if (!window.confirm('接近フェーズをやり直しますか？\n届いた通信、チームのメモ、接触するかの選択は、すべて消えます。\n'
    + '設定フェーズが終わったところ（接近フェーズを始める前）にもどります。')) return;
  const cleared = undoApproach(room());
  if (cleared) ctx.afterPlayChange({ cleared });
}

// ---- ネタばれタイム ---------------------------------------------------------------------

function startRevealPhase() {
  const r = room();
  const noUrl = [];
  for (let g = 1; g <= r.groups; g += 1) if (!(r.meetings && r.meetings[g])) noUrl.push(g);
  const msg = 'ネタばれタイムを始めますか？\n'
    + '全グループの両チームに、おたがいの設定シート全部と、通信ごとの「伝えたかったこと」「受け取った意味」が出ます。\n'
    + (r.play.stage === 'contact' ? '接触フェーズの時間は終わります。\n' : '')
    + '接触フェーズの記録欄（相手が言ったこと・考えたこと）は、ここで確定します。'
    + (noUrl.length ? `\n\nWeb会議のアドレスがないグループ：${noUrl.join('、')}（あとから入れられます）` : '');
  if (!window.confirm(msg)) return;
  if (startReveal(r)) ctx.afterPlayChange({ reveal: 'start' });
}

function endRevealPhase() {
  if (!window.confirm('ネタばれタイムを終えますか？\n（記録は、このあともチーム端末で見られます。話し合いの記録欄も書けます）')) return;
  if (endReveal(room())) ctx.afterPlayChange({});
}

function undoRevealPhase() {
  if (!window.confirm('ネタばれタイムをやめて、接触フェーズ（終わったところ）にもどしますか？\n'
    + 'チーム端末から記録が消えます。書いた話し合いの記録は残ります。')) return;
  if (undoReveal(room())) ctx.afterPlayChange({ revealCleared: true });
}

function renderReveal(r) {
  const p = r.play;
  $('reveal-running').hidden = p.stage !== 'reveal';
  $('reveal-ended').hidden = p.stage !== 'done';
  $('reveal-pause').textContent = p.timer && p.timer.running ? '時間を止める' : '時間を動かす';
  const list = $('reveal-groups');
  list.replaceChildren();
  for (let g = 1; g <= r.groups; g += 1) {
    const url = r.meetings && r.meetings[g];
    const wrote = TEAMS.filter((t) => {
      const n = r.teams[slotId(g, t)].play.notes.discuss;
      return n && n.text.trim();
    });
    list.append(el('li', { 'data-group': String(g) }, `グループ${g}：`,
      el('span', { class: 'tag wait' }, contactLabel(r, g) || '―'),
      el('span', { class: `tag ${url ? 'ok' : 'warn'}` }, url ? '会議のアドレス ✓' : '会議のアドレスがありません'),
      el('span', { class: `tag ${wrote.length === 2 ? 'ok' : 'wait'}` }, `話し合いの記録 ${wrote.length}/2チーム`),
      ' ', el('a', { href: `print.html?g=${g}`, target: '_blank', rel: 'noopener' }, '記録を開く')));
  }
}

function renderQuestions() {
  const ta = $('questions');
  if (document.activeElement === ta || ta.dataset.dirty) return;
  const v = questionsOf(room()).join('\n');
  if (ta.value !== v) ta.value = v;
}

function saveQuestions() {
  const r = room();
  setQuestions(r, $('questions').value);
  delete $('questions').dataset.dirty;
  $('questions').value = questionsOf(r).join('\n');
  $('questions-saved').textContent = '✓ 保存しました';
  setTimeout(() => { $('questions-saved').textContent = ''; }, 3000);
  ctx.afterPlayChange({});
}

function renderPrintLinks() {
  const r = room();
  const box = $('print-links');
  if (box.dataset.key === String(r.groups)) return;
  box.dataset.key = String(r.groups);
  const links = [el('a', { class: 'button', href: 'print.html', target: '_blank', rel: 'noopener', id: 'print-all' }, '全グループ')];
  for (let g = 1; g <= r.groups; g += 1) {
    links.push(el('a', { class: 'button secondary', href: `print.html?g=${g}`, target: '_blank', rel: 'noopener', 'data-group': String(g) }, `グループ${g}`));
  }
  box.replaceChildren(...links);
}

function choiceLabel(v) {
  if (v === 'yes') return '接触する';
  if (v === 'no') return '接触しない';
  return 'まだ選んでいない';
}

export function fmtLeft(ms) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// 1秒ごとに時計だけを書き直す
export function renderClock() {
  const r = room();
  for (const id of ['play-clock', 'contact-clock', 'reveal-clock']) {
    const box = $(id);
    if (!box) continue;
    if (!r || !r.play || !r.play.timer) { box.textContent = ''; continue; }
    const left = leftMs(r.play.timer);
    box.textContent = `残り ${fmtLeft(left)}${r.play.timer.running ? '' : '（止まっています）'}`;
    box.classList.toggle('low', left <= MIN);
  }
}

export function renderPlayControls() {
  const r = room();
  const phase = r.phase;
  $('approach-form').hidden = phase !== 'ready';
  $('approach-controls').hidden = phase !== 'approach';
  $('contact-controls').hidden = phase !== 'contact';
  $('reveal-controls').hidden = phase !== 'reveal';
  const later = ['ready', 'approach', 'contact', 'reveal'].includes(phase);
  $('meetings-box').hidden = !later;
  $('questions-box').hidden = !later;
  $('print-box').hidden = !r.play;
  if (later) {
    renderMeetings();
    renderQuestions();
  }
  if (r.play) renderPrintLinks();
  if (phase === 'approach') renderApproach(r);
  if (phase === 'contact') renderContact(r);
  if (phase === 'reveal') renderReveal(r);
  renderClock();
}

function renderApproach(r) {
  const p = r.play;
  const st = currentStep(r);
  const s = p.settings;
  $('play-settings').textContent = `${PATTERNS[s.pattern].label}・${s.rule === 'B' ? `制限B（${s.maxChars}文字）` : '制限A'}`;
  $('turn-controls').hidden = !st;
  $('decide-controls').hidden = p.stage !== 'decide';
  if (st) {
    const who = st.actors.length > 1 ? '両チーム（同時）' : `チーム${st.actors[0]}`;
    $('play-step').textContent = `第${st.turn}ターン（${st.kind === 'long' ? '遠距離' : '近距離'}）　送る番：${who}　`
      + `（ステップ ${p.step + 1}/${p.schedule.length}）`;
    $('pause-timer').textContent = p.timer.running ? '時間を止める' : '時間を動かす';
    const left = undecided(r).length;
    $('next-step').textContent = left ? `次へ（まだ決めていない ${left}チーム）` : '次へ（全チームが決めました）';
    $('next-step').classList.toggle('secondary', left > 0);
    renderSends(r, st);
  } else {
    $('sends-box').hidden = true;
  }
  if (p.stage === 'decide') {
    const list = $('choices');
    list.replaceChildren();
    for (let g = 1; g <= r.groups; g += 1) {
      list.append(el('li', { 'data-group': String(g) }, `グループ${g}：`,
        TEAMS.map((t) => {
          const v = r.teams[slotId(g, t)].play.choice.value;
          return el('span', { class: `tag ${v ? 'ok' : 'wait'}` }, `チーム${t} ${choiceLabel(v)}`);
        })));
    }
  }
}

// いまのステップで、各チームが決めた通信（先生が確かめて、必要なら書き直してもらう）
function renderSends(r, st) {
  const box = $('sends-box');
  box.hidden = false;
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // 書いている間は作り直さない
  const list = $('sends');
  list.replaceChildren();
  for (let g = 1; g <= r.groups; g += 1) {
    for (const t of st.actors) {
      const slot = slotId(g, t);
      const team = r.teams[slot];
      const mp = team.play;
      const s = mp.sends[r.play.step];
      const row = el('li', { class: 'send-row', 'data-slot': slot }, el('strong', {}, slotLabel(slot)), ' ');
      if (!mp.aware) row.append(el('span', { class: 'tag wait' }, 'まだ気づいていない'));
      else if (!team.device) row.append(el('span', { class: 'tag wait' }, 'チーム端末がない'));
      else if (!s || !s.confirmed) {
        const label = s && s.status === 'returned' ? `書き直し中（伝えたこと：「${s.note}」）` : '考え中';
        row.append(el('span', { class: `tag ${s && s.status === 'returned' ? 'warn' : 'wait'}` }, label));
      } else {
        row.append(el('span', { class: 'tag ok' }, s.choice === 'none' ? '決めた：何も送らない' : '決めた'));
        if (s.choice === 'message') row.append(messageView(s, ctx.sendArtOf(slot, r.play.step)));
        if (s.intent) row.append(el('p', { class: 'intent' }, `伝えたかったこと：${s.intent}`));
        const note = el('input', {
          type: 'text', maxlength: '100', placeholder: '書き直してほしいこと（チームに伝わります）', 'aria-label': `${slotLabel(slot)}に書き直してほしいこと`,
        });
        row.append(el('p', { class: 'row' }, note, el('button', {
          type: 'button',
          class: 'secondary',
          'data-return': slot,
          onclick: () => {
            if (returnSend(room(), slot, note.value)) ctx.afterPlayChange({});
          },
        }, '書き直してもらう')));
      }
      list.append(row);
    }
  }
}

function messageView(s, art) {
  const box = el('div', { class: 'msg own' });
  if (s.words && s.words.length) box.append(el('p', { class: 'msg-words' }, s.words.map((w) => el('span', { class: 'word' }, w))));
  if (s.text) box.append(el('p', { class: 'msg-text' }, s.text));
  if (art) box.append(el('div', { class: 'art' }, artThumb(art, '通信につけた絵')));
  else if (s.hasArt) box.append(el('p', { class: 'muted' }, '＋絵1枚'));
  return box;
}

function renderContact(r) {
  const p = r.play;
  $('contact-running').hidden = p.stage !== 'contact';
  $('contact-pause').textContent = p.timer && p.timer.running ? '時間を止める' : '時間を動かす';
  $('contact-ended').hidden = p.stage !== 'ended';
  const list = $('contact-groups');
  list.replaceChildren();
  for (let g = 1; g <= r.groups; g += 1) {
    const label = contactLabel(r, g);
    const url = r.meetings && r.meetings[g];
    list.append(el('li', { 'data-group': String(g) }, `グループ${g}：`,
      el('span', { class: `tag ${label === '接触' ? 'ok' : 'wait'}` }, label),
      label === '接触' ? el('span', { class: `tag ${url ? 'ok' : 'warn'}` }, url ? '会議のアドレス ✓' : '会議のアドレスがありません') : null));
  }
}

// ---- Web 会議のアドレス ----------------------------------------------------------------

function renderMeetings(force = false) {
  const r = room();
  const form = $('meetings-list');
  const same = $('meet-same').checked;
  const key = `${r.code}|${r.groups}|${same}`;
  if (force || form.dataset.key !== key) {
    form.dataset.key = key;
    form.replaceChildren();
    const n = same ? 1 : r.groups;
    for (let g = 1; g <= n; g += 1) {
      form.append(el('p', { class: 'row meet-row' },
        el('label', { for: `meet-${g}` }, same ? '全グループ' : `グループ${g}`),
        el('input', {
          type: 'url', id: `meet-${g}`, 'data-group': String(g), placeholder: 'https://meet.google.com/… や https://zoom.us/j/…',
          maxlength: '500', autocomplete: 'off',
        })));
    }
  }
  for (const input of form.querySelectorAll('input[data-group]')) {
    if (document.activeElement === input) continue;
    const v = (r.meetings && r.meetings[Number(input.dataset.group)]) || '';
    if (input.value !== v && !input.dataset.dirty) input.value = v;
  }
  for (const input of form.querySelectorAll('input[data-group]')) {
    input.oninput = () => { input.dataset.dirty = '1'; };
  }
}

function saveMeetings() {
  const r = room();
  const same = $('meet-same').checked;
  const bad = [];
  if (same) {
    const v = $('meet-1').value;
    for (let g = 1; g <= r.groups; g += 1) if (!setMeeting(r, g, v)) bad.push(g);
  } else {
    for (let g = 1; g <= r.groups; g += 1) if (!setMeeting(r, g, $(`meet-${g}`).value)) bad.push(g);
  }
  $('meetings-error').textContent = bad.length
    ? 'https:// で始まるアドレスを入れてください（http:// のアドレスや、ほかの書き方は使えません）。'
    : '';
  if (!bad.length) {
    for (const input of $('meetings-list').querySelectorAll('input')) delete input.dataset.dirty;
    $('meetings-saved').textContent = '✓ 保存しました';
    setTimeout(() => { $('meetings-saved').textContent = ''; }, 3000);
  }
  ctx.afterPlayChange({});
  renderMeetings(true);
}

// ---- チームの様子（グループの一覧に出す1行） -----------------------------------------

export function playLine(slot) {
  const r = room();
  const team = r.teams[slot];
  const mp = team.play;
  if (!mp || !r.play) return null;
  const tags = [];
  tags.push(el('span', { class: `tag ${mp.aware ? 'ok' : 'wait'}` }, mp.aware ? '探知 ✓' : 'まだ気づいていない'));
  const st = currentStep(r);
  if (st && st.actors.includes(slot.slice(-1)) && mp.aware && team.device) {
    const s = mp.sends[r.play.step];
    let label = '考え中';
    let cls = 'wait';
    if (s && s.confirmed) { label = s.choice === 'none' ? '決めた（何も送らない）' : '決めた（通信）'; cls = 'ok'; }
    else if (s && s.status === 'returned') { label = '書き直し中'; cls = 'warn'; }
    tags.push(el('span', { class: `tag ${cls}`, 'data-send': slot }, label));
  }
  if (r.play.stage === 'decide') {
    tags.push(el('span', { class: `tag ${mp.choice.value ? 'ok' : 'wait'}` }, choiceLabel(mp.choice.value)));
  }
  if (r.phase === 'reveal') {
    const n = mp.notes.discuss;
    const wrote = !!(n && n.text.trim());
    tags.push(el('span', { class: `tag ${wrote ? 'ok' : 'wait'}` }, wrote ? '話し合いの記録 ✓' : '話し合いの記録 まだ'));
  }
  tags.push(el('span', { class: 'tag wait' }, `受信 ${mp.inbox.length}`));
  return el('div', { class: 'line play-line' }, tags);
}

// ---- くわしく見る（チームの通信の記録） ------------------------------------------------

export function playDetail(slot) {
  const r = room();
  const team = r.teams[slot];
  const mp = team && team.play;
  if (!mp || !r.play) return null;
  const box = el('div', { class: 'panel' }, el('h3', { style: 'margin-top:0' }, '通信の記録（チームの中だけのメモもふくむ）'));
  const entries = [];
  for (const it of mp.inbox) entries.push({ order: it.afterStep + 0.5, n: it.n, item: it });
  for (const [k, s] of Object.entries(mp.sends)) {
    if (s.status === 'delivered' || s.status === 'none') entries.push({ order: Number(k), n: 0, send: s, step: Number(k) });
  }
  entries.sort((a, b) => (a.order - b.order) || (a.n - b.n));
  if (!entries.length) box.append(el('p', { class: 'muted' }, 'まだ何もありません。'));
  const notes = mp.notes;
  for (const e of entries) {
    if (e.send) {
      const s = e.send;
      const row = el('div', { class: 'entry own' },
        el('p', { class: 'entry-head' }, `ステップ${e.step + 1}　送ったもの`,
          el('span', { class: 'tag' }, s.status === 'delivered' ? '届けた' : '何も送らなかった')));
      if (s.status === 'delivered') row.append(messageView(s, ctx.sendArtOf(slot, e.step)));
      if (s.intent) row.append(el('p', { class: 'intent' }, `伝えたかったこと：${s.intent}`));
      const guess = notes[`guess:${e.step}`];
      if (guess && guess.text) row.append(el('p', { class: 'intent' }, `予想メモ：${guess.text}`));
      box.append(row);
      continue;
    }
    const it = e.item;
    const row = el('div', { class: `entry ${it.type}` },
      el('p', { class: 'entry-head' }, [it.turn ? `第${it.turn}ターン` : '', ITEM_TYPES[it.type]].filter(Boolean).join('　')));
    if (it.type === 'message') {
      row.append(messageView(it, it.art && it.art.send ? ctx.sendArtOf(it.art.send, it.art.step) : null));
      const mean = notes[`mean:${it.n}`];
      if (mean && mean.text) row.append(el('p', { class: 'intent' }, `受け取った意味：${mean.text}`));
    } else if (it.type === 'alien') {
      row.append(el('p', {}, `外見カード：${cardName('appearance', it.card)}　${it.desc || ''}`));
    } else if (it.type === 'ship' && it.desc) {
      row.append(el('p', {}, it.desc));
    }
    box.append(row);
  }
  // 待っている間の予想メモ（相手の番のもの）
  for (const [key, n] of Object.entries(notes)) {
    if (!key.startsWith('guess:') || !n.text) continue;
    const step = Number(key.slice(6));
    if (mp.sends[step]) continue; // 自分の番に書いたものは上に出した
    box.append(el('p', { class: 'intent' }, `ステップ${step + 1}の予想メモ：${n.text}`));
  }
  if (r.play.stage === 'decide' || r.phase === 'contact' || r.phase === 'reveal') {
    box.append(el('p', {}, `接触するか：${choiceLabel(mp.choice.value)}`));
  }
  for (const [key, label] of [['heard', '相手が言ったこと'], ['thought', 'そこから考えたこと'], ['discuss', 'ネタばれタイムの話し合い']]) {
    if (notes[key] && notes[key].text) box.append(el('p', { class: 'intent' }, `${label}：${notes[key].text}`));
  }
  return box;
}

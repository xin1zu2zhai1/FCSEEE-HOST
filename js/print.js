// 記録の印刷：ホストの端末に保存したルームの記録を読んで、グループごとの記録を出す。
// 読むだけで、どこにも送らない（通信の部品も読み込まない）。
//   print.html … 全グループ　print.html?g=2 … グループ2だけ
// ホストの画面で記録が変わると（同じ端末の別のタブ）、書き直す。

import { createStore } from '../../FCSEEE/shared/storage.js';
import { el, $, fmtDate } from '../../FCSEEE/shared/ui.js';
import { isValidDrawing } from '../../FCSEEE/shared/drawing.js';
import { PHASE_LABELS } from '../../FCSEEE/shared/setting.js';
import { groupRecord, artRefOf, questionsOf } from '../../FCSEEE/shared/reveal.js';
import { recordView } from '../../FCSEEE/shared/recordview.js';

const store = createStore('fcseee-host');

// 絵：設定の絵（art:{参加番号}:{チーム}:{種類}）と、通信につけた絵（sendart:{参加番号}:{チーム}:{ステップ}）
function artOf(room, g, id) {
  const ref = artRefOf(g, id);
  if (!ref) return null;
  if (ref.send) {
    const d = store.get(`sendart:${room.code}:${ref.send}:${ref.step}`);
    return isValidDrawing(d) ? d : null;
  }
  const a = store.get(`art:${room.code}:${ref.setting}:${ref.kind}`);
  const s = room.teams[ref.setting] && room.teams[ref.setting].setup;
  return a && s && a.rev === s.art[ref.kind].rev && isValidDrawing(a.data) ? a.data : null;
}

function wantGroup(room) {
  const g = Number(new URLSearchParams(location.search).get('g'));
  return Number.isInteger(g) && g >= 1 && g <= room.groups ? g : 0;
}

function render() {
  const room = store.get('room');
  const status = $('print-status');
  const records = $('records');
  if (!room || typeof room.code !== 'string' || !room.teams) {
    status.textContent = 'この端末に、ルームの記録がありません。ホストの画面を開いた端末（ブラウザ）で開いてください。';
    records.replaceChildren();
    return;
  }
  const sel = $('print-group');
  if (sel.dataset.groups !== String(room.groups)) {
    sel.dataset.groups = String(room.groups);
    sel.replaceChildren(el('option', { value: '0' }, '全グループ'),
      ...Array.from({ length: room.groups }, (_, i) => el('option', { value: String(i + 1) }, `グループ${i + 1}`)));
  }
  const want = wantGroup(room);
  sel.value = String(want);
  $('print-title').textContent = `ファーストコンタクト・シミュレーション　記録${want ? `（グループ${want}）` : ''}`;
  $('print-sub').textContent = `${fmtDate(room.createdAt)}　${PHASE_LABELS[room.phase] || ''}の時点`;

  const qs = $('print-questions');
  qs.replaceChildren();
  if (room.phase === 'reveal') {
    qs.append(el('section', { class: 'panel' }, el('h2', { style: 'margin-top:0' }, '話し合いの問い'),
      el('ol', {}, questionsOf(room).map((q) => el('li', {}, q)))));
  }

  const list = want ? [want] : Array.from({ length: room.groups }, (_, i) => i + 1);
  const nodes = [];
  for (const g of list) {
    const rec = groupRecord(room, g, { print: true });
    if (rec) nodes.push(recordView(rec, (id) => artOf(room, g, id), { print: true }));
  }
  records.replaceChildren(...nodes);
  status.textContent = nodes.length
    ? `${nodes.length}グループの記録です。`
    : 'まだ記録がありません（接近フェーズを始めると、記録ができます）。';
  $('print-btn').disabled = nodes.length === 0;
}

$('print-group').addEventListener('change', () => {
  const g = Number($('print-group').value);
  history.replaceState(null, '', g ? `?g=${g}` : location.pathname);
  render();
});
$('print-btn').addEventListener('click', () => window.print());

let timer = null;
addEventListener('storage', (e) => {
  if (e.key && !e.key.startsWith('fcseee-host:')) return;
  clearTimeout(timer);
  timer = setTimeout(render, 300);
});

render();

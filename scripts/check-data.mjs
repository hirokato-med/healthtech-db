#!/usr/bin/env node
/**
 * データの矛盾・取りこぼしを点検する（直さずに知らせるだけ）。
 *
 *   node scripts/check-data.mjs          # 項目ごとの件数と例
 *   node scripts/check-data.mjs --all    # 例をすべて出す
 *   node scripts/check-data.mjs --strict # 「直すべき」が1件でもあれば終了コード1
 *
 * 「直すべき」は公開して困るもの（作業メモが残っている、状態と日付が食い違う、存在しない会社を指している など）。
 * 「確かめたい」は埋めたい空欄や重複の候補。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8'));
const services = read('services.json');
const companies = read('companies.json');
const taxonomy = read('taxonomy.json');
const all = process.argv.includes('--all');
const strict = process.argv.includes('--strict');

const companyIds = new Set(companies.map((c) => c.id));
const typeCat = new Map(taxonomy.flatMap((c) => c.types.map((t) => [t.slug, c.category])));
const adjacent = new Set(taxonomy.flatMap((c) => c.types.filter((t) => t.scope === 'adjacent').map((t) => t.slug)));
const STOPPED = new Set(['終了', '譲渡', '統合', '休止']);
const today = new Date().toISOString().slice(0, 10);
// サイトに出る文に残ってはいけない作業メモ
const MEMO = /開始時期は|開始年は|特定できず|確認できず|未確認|要確認|表示形式|沿革上|一覧上|取得テキスト|TODO|grep/;
const label = (s) => `${s.id} ${s.name}（${s.company}）`;

const must = [], want = [];
const add = (list, name, items, fmt = label) => list.push({ name, items: items.map(fmt) });

// 直すべき
add(must, '説明文に作業メモが残っている', services.filter((s) => MEMO.test(s.description ?? '')));
add(must, '「提供中」なのに終了日がある', services.filter((s) => s.status === '提供中' && s.endedAt));
add(must, '止まった事業なのに止まった理由が空', services.filter((s) => STOPPED.has(s.status) && !s.suspension?.temporary && !s.endReasons?.length));
add(must, '開始が終了より後', services.filter((s) => s.startedAt && s.endedAt && s.startedAt.slice(0, 7) > s.endedAt.slice(0, 7)));
add(must, '「提供中」なのに開始が未来の日付', services.filter((s) => s.status === '提供中' && s.startedAt && s.startedAt > today));
add(must, 'DB にない会社を指している', services.filter((s) => s.companyId && !companyIds.has(s.companyId)));
add(must, '事業の種類が空か、無い種類', services.filter((s) => !typeCat.has(s.type)));
add(must, 'カテゴリが事業の種類と合わない', services.filter((s) => typeCat.has(s.type) && typeCat.get(s.type) !== s.category));
add(must, '出典が無い', services.filter((s) => !s.sources?.length));
add(must, '説明文・教訓が文字列でない（まとめ処理で壊れた など）', services.filter((s) => ['description', 'lessons', 'endReasonNote'].some((k) => s[k] != null && typeof s[k] !== 'string')));
add(must, '節目の日付の形がおかしい', services.filter((s) => (s.milestones ?? []).some((m) => m.date && !/^\d{4}(-\d{2}){0,2}$/.test(m.date))));
// グループ会社（有価証券報告書から）：議決権は 0〜100、日付は YYYY-MM、名前と関係は必須
const badGroup = (g) => !g.sourceLabel || !Array.isArray(g.members) || g.members.some((m) => !m.name || !m.relation || (m.voting != null && !(m.voting >= 0 && m.voting <= 100)) || (m.since && !/^\d{4}(-\d{2})?$/.test(m.since))) || (g.former ?? []).some((m) => !m.name || !m.how || (m.end && !/^\d{4}(-\d{2})?$/.test(m.end)));
add(must, 'グループ会社の形がおかしい', companies.filter((c) => c.group && badGroup(c.group)), (c) => `${c.id} ${c.name}`);
// 関連会社の欄が空白・カンマで細切れになっていないか（「米国子会社:」「Inc.」「(ドイツ)」「など」だけの要素）
const fragment = (x) => /[:：]$/.test(x) || /^[(（][^)）]*[)）]$/.test(x) || /^(inc|ltd|co|corp|corporation|limited|llc|gmbh|s\.a|pte|など)\.?$/i.test(x) || /^[A-Za-z0-9]{1,3}$/.test(x);
add(must, '関連会社の欄が細切れになっている', companies.filter((c) => (c.relatedCompanies ?? []).some(fragment)), (c) => `${c.id} ${c.name}`);
add(must, '医療機器の情報と「医療機器ではない」が両方ある', services.filter((s) => s.device && s.nonDevice));
// 終了予定と一時停止：未来の終了日は plannedEnd に入れ、status は「提供中」のまま。日付が来ても自動で変えない
add(must, '終了日が未来なのに止まった事業になっている（plannedEnd に入れて「提供中」に）', services.filter((s) => STOPPED.has(s.status) && s.endedAt && s.endedAt.slice(0, 7) > today.slice(0, 7)));
add(must, '終了予定の形がおかしい（kind・date が必要、status は「提供中」）', services.filter((s) => s.plannedEnd && (!['終了', '販売終了', '譲渡', '統合'].includes(s.plannedEnd.kind) || !/^\d{4}-\d{2}(-\d{2})?$/.test(s.plannedEnd.date ?? '') || (!s.plannedEnd.confirmedAt && s.status !== '提供中'))));
// 止まったあとのサービスの扱い（after.fate）は決まった選択肢だけ（止まった事業のページの内訳の合計が全体と合うように）。詳しい事情は after.note に
const FATES = ['同一サービス継続（運営会社が変更）', '別サービスへ移行', '一部継続', '提供終了', '休止中', '未確認'];
add(must, 'その後のサービスの扱い（after.fate）が決まった選択肢にない', services.filter((s) => s.after && !FATES.includes(s.after.fate)));
add(must, '止まった理由の記載（endReasonInfo.stated）が決まった選択肢にない', services.filter((s) => s.endReasonInfo && !['明示あり', '経過だけ', '非公表（会社が明示）', '理由を確認できていない'].includes(s.endReasonInfo.stated)));
// 日付の書式：YYYY・YYYY-MM・YYYY-MM-DD 以外（「2024-秋」「1960年代」など）は画面でそのまま出るので知らせる
add(want, '開始日・終了日の書式が YYYY／YYYY-MM／YYYY-MM-DD でない', services.filter((s) => [s.startedAt, s.endedAt, s.knownSince].some((d) => d && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(d))));
add(must, '一時停止なのに status が「休止」でない', services.filter((s) => s.suspension?.temporary && !s.suspension.resumedAt && s.status !== '休止'));
// 画面に出る会社の説明（資金調達は画面に出る回ごとの注記と累計の注記だけ。会社ごとの note は出ない）・提携と資金調達の注記に、作業の言葉（ファイル名・内部の一覧・リストの出どころ）を残さない
const INTERNAL = /要確認|\.json|一覧メモ|頃の一覧|一覧では創薬|投資家ページに出|DBでは|DBの[a-z]|DB の記録|STARTUP DB|INITIALでは|リストでは|リストの(?:URL|出典|日付|約|\d)|名前解決|当方確認|スタートアップDB|DB掲載|DB上の|DBに(?:ある|記載|登録)|以前DB|企業DB/;
add(must, '会社の説明・沿革に作業の言葉が残っている', companies.filter((c) => INTERNAL.test(`${c.description ?? ''} ${c.overview ?? ''} ${JSON.stringify(c.history ?? '')} ${c.ended?.note ?? ''} ${JSON.stringify(c.profile ?? '')}`)), (c) => `${c.id} ${c.name}`);
add(must, '事業の説明・経緯に作業の言葉が残っている', services.filter((s) => INTERNAL.test(`${s.description} ${s.endReasonNote ?? ''} ${s.endReasonCaveat ?? ''} ${s.stageNote ?? ''} ${JSON.stringify(s.milestones ?? '')} ${JSON.stringify(s.after ?? '')}`)));
add(must, '提携の注記に作業の言葉が残っている', read('partnerships.json').filter((p) => INTERNAL.test(p.note ?? '')), (p) => `${p.from} × ${p.to}：${p.note.slice(0, 40)}`);
add(must, '資金調達の注記に作業の言葉が残っている', Object.entries(read('fundings.json')).flatMap(([id, v]) => [...(Array.isArray(v) ? v : [...(v.rounds ?? []), v.total ?? {}])].filter((r) => INTERNAL.test(r.note ?? '')).map((r) => ({ id, note: r.note }))), (r) => `${r.id} ${r.note.slice(0, 40)}`);
add(must, '会社の説明文に「上場企業」とあるのに上場区分が「上場」でない（上場廃止の時期を書く）', companies.filter((c) => /上場企業|上場している/.test(c.description ?? '') && !/上場廃止|元上場/.test(c.description ?? '') && c.exit !== '上場'), (c) => `${c.id} ${c.name}（${c.exit}）`);

// 確かめたい（デジタルヘルスの中心を先に並べる）
const digitalFirst = (a, b) => Number(adjacent.has(a.type)) - Number(adjacent.has(b.type));
add(want, '説明文が短い（25字未満）', services.filter((s) => (s.description ?? '').length < 25).sort(digitalFirst));
// 会社：メモのような説明（「元はアメリカ」など）、近況の重複（同じ月に似た文）、本文の頭に日付を重ねた近況
const coLabel = (c) => `${c.id} ${c.name}`;
add(want, '会社の説明が短い（16字未満）', companies.filter((c) => c.description && c.description.length < 16), coLabel);
const bigrams = (t) => new Set([...t.replace(/[\s、。「」（）()・]/g, '')].map((ch, i, a) => ch + (a[i + 1] ?? '')).slice(0, -1));
const similar = (a, b) => { const x = bigrams(a), y = bigrams(b); const n = [...x].filter((k) => y.has(k)).length; return n / Math.max(1, Math.min(x.size, y.size)); };
add(want, '近況に同じ月の似た文がある', companies.filter((c) => (c.history ?? []).some((h, i, arr) => arr.some((o, j) => j > i && (o.date ?? '').slice(0, 7) === (h.date ?? '').slice(0, 7) && similar(o.text, h.text) >= 0.6))), coLabel);
add(want, '近況の本文が日付で始まる（日付は date に入れる）', companies.filter((c) => (c.history ?? []).some((h) => /^\d{4}(年|-)/.test(h.text))), coLabel);
add(want, '開始時期も提供を確認できた時点も空', services.filter((s) => !s.startedAt && !s.knownSince).sort(digitalFirst));
add(want, '止まった事業で終了日が空', services.filter((s) => STOPPED.has(s.status) && !s.endedAt).sort(digitalFirst));
add(want, '止まった理由が unknown', services.filter((s) => STOPPED.has(s.status) && s.endReasons?.includes('unknown')).sort(digitalFirst));
add(want, '予定日経過・実施確認待ち（終了・譲渡したか確かめて confirmedAt と status を入れる）', services.filter((s) => s.plannedEnd && !s.plannedEnd.confirmedAt && s.plannedEnd.date < today.slice(0, s.plannedEnd.date.length)));
add(want, '止まった理由の出どころが空（node scripts/classify-end-basis.mjs）', services.filter((s) => STOPPED.has(s.status) && !s.suspension?.temporary && !s.endReasonInfo));
// 過去の出来事（pastEvents）は運営・名前・提供の変化だけ。承認・提供開始・親会社の変更などの節目は milestones に
add(want, '過去の出来事に節目が混ざっている（承認・提供開始・親会社の変更は milestones に）', services.filter((s) => (s.pastEvents ?? []).some((e) => !/譲渡|名称|改称|商号|終了|統合|移管|承継|休止|停止|吸収|合併|運営会社|撤退|移行|販売元|提供元|切り替|製造販売業者/.test(e.text))));
// 同じ事業の重複候補：同じ事業の種類で、公式サイトが同じか、名前の核（かっこ・「」の中、英字名）が同じ
{
  const core = (n = '') => { const t = n.normalize('NFKC'); const q = t.match(/「([^」]+)」/)?.[1] ?? t.match(/[A-Za-z][A-Za-z0-9 .'-]{2,}/)?.[0] ?? t.replace(/[（(].*?[)）]/g, ''); return q.toLowerCase().replace(/[\s・.'-]/g, ''); };
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') + new URL(u).pathname.replace(/\/$/, ''); } catch { return ''; } };
  // 名前の近さ（かっこの中を除いた2文字ずつの重なり）。同じ会社の別の事業（同じ一覧ページを公式サイトにしている）を外す
  const bi = (n) => { const t = n.normalize('NFKC').replace(/[（(].*?[)）]/g, '').replace(/[「」\s]/g, '').toLowerCase(); return new Set([...t].map((_, i) => t.slice(i, i + 2)).filter((x) => x.length === 2)); };
  const sim = (a, b) => { const A = bi(a), B = bi(b); const n = [...A].filter((x) => B.has(x)).length; return n / Math.max(1, Math.min(A.size, B.size)); };
  const dups = [];
  const seen = new Map();
  // 確かめて別の事業と判断した組（data/reviewed-not-duplicates.json）と、事業群とその製品（groupId）は出さない
  const reviewed = new Set((fs.existsSync(path.join(ROOT, 'data', 'reviewed-not-duplicates.json')) ? read('reviewed-not-duplicates.json').pairs : []).map(([a, b]) => [a, b].sort().join('|')));
  const linked = (a, b) => a.groupId === b.id || b.groupId === a.id || (a.groupId && a.groupId === b.groupId) || reviewed.has([a.id, b.id].sort().join('|'));
  for (const x of services) {
    // 公式サイトのページが同じ（トップページだけのものは会社のサイトなので使わない）、または「」の中の名前が同じ
    const h = hostOf(x.hp);
    const q = x.name.normalize('NFKC').match(/「([^」]{2,})」/)?.[1]?.toLowerCase().replace(/[\s・.'-]/g, '');
    for (const k of [h && h.includes("/") && `h:${x.type}:${h}`, q && `n:${x.type}:${q}`].filter(Boolean)) {
      const o = seen.get(k);
      if (o && o.id !== x.id && sim(o.name, x.name) >= 0.4 && !linked(o, x) && !dups.some((d) => d.includes(x.id))) dups.push(`${o.id}｜${x.id} ${x.name}（${o.company} / ${x.company}）`);
      else seen.set(k, x);
    }
  }
  want.push({ name: '同じ事業の重複候補（公式サイトか名前の核が同じ。node scripts/merge-services.mjs 残すid 消すid）', items: dups });
}
add(want, '状態が「不明」', services.filter((s) => s.status === '不明').sort(digitalFirst));
add(want, '出典が1つだけ', services.filter((s) => s.sources?.length === 1).sort(digitalFirst));
// 同じ会社の中で、「」の中身か括弧より前の名前が同じもの
const norm = (s = '') => s.normalize('NFKC').replace(/株式会社|合同会社|[\s「」『』（）()・]/g, '').toLowerCase();
const core = (n) => norm((n.match(/「([^」]+)」/) ?? [])[1] ?? n.replace(/[（(].*$/, ''));
const seen = new Map(), dup = [];
// 見比べて別の事業だと確かめた組（data/distinct-pairs.json）は候補から外す
const distinctFile = path.join(ROOT, 'data', 'distinct-pairs.json');
const distinct = new Set((fs.existsSync(distinctFile) ? JSON.parse(fs.readFileSync(distinctFile, 'utf8')).pairs : []).map((p) => [...p].sort().join('|')));
for (const s of services) {
  const k = `${s.companyId ?? norm(s.company)}|${core(s.name)}`;
  if (seen.has(k) && !distinct.has([seen.get(k).id, s.id].sort().join('|'))) dup.push(`${seen.get(k).id} ⇔ ${label(s)}`); else if (!seen.has(k)) seen.set(k, s);
}
want.push({ name: '同じ会社で名前が重なる（重複の候補）', items: dup });
const live = companies.filter((c) => !['閉鎖', '合併', '活動停止'].includes(c.exit));
const svcCount = new Map();
for (const s of services) if (s.companyId) svcCount.set(s.companyId, (svcCount.get(s.companyId) ?? 0) + 1);
add(want, '事業が1件も無い存続会社', live.filter((c) => !svcCount.get(c.id)), (c) => `${c.id} ${c.name}`);
add(want, '法人番号があるのに仮の id（jp-）の会社', companies.filter((c) => c.id.startsWith('jp-') && /^\d{13}$/.test(c.corporateNumber ?? '')), (c) => `${c.id} ${c.name}`);

const show = (title, list) => {
  console.log(`\n■ ${title}`);
  for (const { name, items } of list) {
    console.log(`  ${items.length ? '●' : '○'} ${name}：${items.length} 件`);
    for (const i of all ? items : items.slice(0, 3)) console.log(`      ${i}`);
  }
};
const dig = services.filter((s) => !adjacent.has(s.type));
console.log(`事業 ${services.length} 件（デジタルヘルスの中心 ${dig.length}・周辺 ${services.length - dig.length}）／企業 ${companies.length} 社`);
show('直すべき', must);
show('確かめたい', want);
if (strict && must.some((m) => m.items.length)) process.exit(1);

'use strict';
/*
 * 반출목록 재고 제한 — 「열린기획 장비리스트」의 음향·영상장비 재고현황 페이지 표를 읽어
 * 반출목록 품목마다 보유 수량을 정하고, 기간이 겹치는 일정에서 이미 적은 수량을 뺀 만큼만 적게 합니다.
 *  - 음향: 스피커(메인·모니터) · 무선·인이어 「세트현황」 · 유선마이크·DI. 앰프 등은 제한 없음
 *  - 영상: LED(판·박스 따로) · 콘솔 · 프로세서 · OPTI · 케이블·파워팩 · ETC · 노트북 · MONITOR · TV
 *  - 표의 가장 최근 연도 칸 기준(「?」면 그 전 해). 재고현황 표에 없는 품목은 제한 없음
 * 노션 재고현황 페이지는 읽기만 합니다.
 */
const PAGES = {
  spk: '413d2f7f513181e88823ff43b026da51', wl: '413d2f7f513181e9b474cf47fb2a1b1b', mic: '413d2f7f513181468ec5c067e3fe6907',
  vled: '414d2f7f5131816fb522ef768accfa8e', vcon: '414d2f7f513181428a94ebfa4eada6b7', vproc: '414d2f7f513181b98650e3b754a22d38',
  vcab: '414d2f7f513181719823dd43522bc47a', vetc: '414d2f7f51318110953cd857f73b778c',
  cab: '413d2f7f5131819bb505dd3ff7e8032e',
};
// 표가 토글 제목 안에 들어 있는 페이지 (토글 안 표까지 읽음. 토글 안 굵은 소제목이 있으면 그걸 표 제목으로)
const NESTED = new Set(['cab']);
// 반출목록 분류 → { page: 재고현황 페이지, head: 표 바로 위 제목이 이 글자로 시작하는 표만, joinHead: 「제목 + 이름」으로 찾기 }
const CAT = {
  '메인': { page: 'spk' }, '모니터': { page: 'spk' }, '무선': { page: 'wl', setOnly: true }, '인이어': { page: 'wl', setOnly: true }, '마이크': { page: 'mic' }, 'DI': { page: 'mic' },
  'LED': { page: 'vled', joinHead: true },
  '영상콘솔': { page: 'vcon' },
  'PROCESSOR': { page: 'vproc', head: '프로세서' }, 'OPTI': { page: 'vproc', head: 'OPTI' },
  'Gloshine power': { page: 'vcab', head: 'Gloshine power' }, 'Dicolor power': { page: 'vcab', head: 'Dicolor power' },
  'Gloshine VA': { page: 'vcab', head: 'Gloshine VA' }, 'POWER PACK': { page: 'vcab', head: 'POWER PACK' },
  'LAN': { page: 'vcab', head: 'LAN' }, 'OPTI CABLE': { page: 'vcab', head: 'OPTI CABLE' },
  'HDMI': { page: 'vcab', head: 'HDMI' }, 'SDI': { page: 'vcab', head: 'SDI' },
  '영상ETC': { page: 'vetc', head: 'ETC' }, '노트북': { page: 'vetc', head: '노트북' },
  'MONITOR': { page: 'vetc', head: 'MONITOR' }, 'TV': { page: 'vetc', head: 'TV' },
  'XLR': { page: 'cab', sum: true }, '멀티': { page: 'cab', sum: true },
};
// 합산형: 반출목록 이름 → [표 제목에 들어간 글자, 표 줄 이름]... 을 모두 더한 값 (하나라도 숫자가 없으면 제한 없음)
// XLR 표: 3m·10m·20m은 Belden만, 5m은 Canare 5m (명기님 요청 2026-11-24)
const SUM = {
  XLR: {
    '3m': [['XLR (Mic Line)', 'Belden 3m']], '5m': [['XLR (Mic Line)', 'Canare 5m']], '10m': [['XLR (Mic Line)', 'Belden 10m']], '20m': [['XLR (Mic Line)', 'Belden 20m']],
    '3.5-XLR': [['XLR (Mic Line)', '3.5 ↔ XLR']],
    // 2ch는 세지 않음 (명기님 요청)
    '4ch': [['라인', '4ch 5m'], ['라인', '4ch 3m']],
    '55(mono)': [['라인', '55 cable']], '55(stereo)': [['라인', '55 cable (ST)']],
    'aes/ebu 3m': [['라인', 'AES/EBU 3m']], 'aes/ebu 10m': [['라인', 'AES/EBU 10m']],
    '16patch': [['멀티 패치', '16patch (5m)']], '20patch': [['멀티 패치', '20patch (8m)']],
    // UTP·8ch·3.5-Ctype는 세지 않음 (명기님 요청)
  },
  // 숫자만 적힌 항목은 재고표와 상관없는 고정값 (명기님 지정)
  멀티: {
    'Digi-4ch-30m': [['멀티케이블', '디지털 4p 30m']],
    'Digi-4ch-50m': [['멀티케이블', '디지털 4p 50m'], ['멀티케이블', '디지털 4p 50m (벨덴)']],
    'Anal-4ch-30m': [6],
    'Anal-4ch-50m': [['멀티케이블', '아날로그 4p 50m']],
    '12ch': [['멀티케이블', '12멀티 30m'], ['멀티케이블', '12멀티 35m']],
    '16ch-30m': [['멀티케이블', '16멀티 30m']], '16ch-50m': [['멀티케이블', '16멀티 50m']], '24ch': [['멀티케이블', '24멀티 30m']],
    '12채널 박스': [['멀티 패치', '12CH-INOUT (BOX)']], '16채널 박스': [['멀티 패치', '16CH-INOUT (BOX)']],
    '24채널 박스': [['멀티 패치', '24CH-IN (BOX)'], ['멀티 패치', '24CH-INOUT (BOX)']],
    '12채널 꼬리': [['멀티 패치', '12CH-TAIL']], '16채널 꼬리': [['멀티 패치', '16CH-TAIL']], '24채널 꼬리': [['멀티 패치', '24CH-TAIL']],
  },
};
// 반출목록 이름 → 재고현황 표 이름 (이름이 다른 것만)
const ALIAS = {
  'V25': 'V25-Ⅱ', 'PRX715': '715', 'PRX615': '615', 'PRX612': '612',
  'MKE2(beige)': 'mke2 베이지', 'MKE2(BK)': 'mke2 블랙', 'SM58': 'SM58 (S 포함)',
  'BETA98 H/C(WL)': 'BETA98 H/C (무선용)',
};
const CACHE_MS = 5 * 60 * 1000;   // 5분 지나면 뒤에서 새로 읽음 (기다리지 않음)
// 「반출 가능 수량표」 (열린기획 장비리스트 맨 아래, 12/6 이름 변경) — 반출목록 수량 제한의 기준 (명기님 결정 2026-12-05)
//  - 표 제목(###) = 반출목록 칸, 줄 = 품목(반출목록 이름 그대로). 품목·순서는 반출목록 쪽(코드)이 정하고 이 표는 「수량」만 읽음
//  - 재고현황에 같은 이름이 있는 품목(🔗 자동) = 재고현황 수량을 그대로 쓰고, 이 표의 숫자도 서버가 맞춰 고침
//  - 이름이 다르거나 여러 줄을 합친 품목·재고현황에 없는 품목(✏️ 직접) = 이 표에 적힌 숫자
//  - 빈칸·0 = 제한 없음(「남음」 표시 없음). 가장 최근 연도 칸 기준
const BASE_PAGE = process.env.GEAR_BASE_PAGE || '42dd2f7f513181b5961dcb0d8a81ee7b';
// 기준 재고표의 표 제목 → 반출목록 분류 (gear.html 칸과 같음)
const BASE_HEAD = {
  'MAIN SPEAKER + AMP': ['메인', '앰프'], 'Mon SPEAKER': ['모니터'], '스피커선': ['스피커선'],
  'Console · local · DSP · stage BOX · 광케이블': ['콘솔'], '콘솔 및 부가장비': ['콘솔'], '무선 마이크': ['무선'], '유선 마이크 + D.I box': ['마이크', 'DI'], '유선 마이크 + D.I box + 건전지': ['마이크', 'DI'],
  '인이어': ['인이어'], '퍼스널 및 네트워크 용품': ['퍼스널'], '무전기 + 인터컴': ['무전기'], '전기시스템 + 메인선': ['전기'],
  '32A 케이블': ['32A'], '멀티 케이블': ['멀티'], 'XLR 및 랜선': ['XLR'], '전원선': ['전원'], '마이크 & 스피커 스탠드': ['스탠드'],
  '우천·고정·프로텍터용품': ['우천'], '기타 항목 (스플리터·호이스트 등)': ['기타'], '구조물 및 기타물품': ['구조물'],
  'LED': ['LED'], 'CONSOLE': ['영상콘솔'], 'PROCESSOR': ['PROCESSOR'], 'OPTI': ['OPTI'],
  'CABLE · Gloshine power': ['Gloshine power'], 'CABLE · Dicolor power': ['Dicolor power'], 'CABLE · Gloshine VA': ['Gloshine VA'],
  'POWER PACK': ['POWER PACK'], 'LAN': ['LAN'], 'OPTI CABLE': ['OPTI CABLE'], 'HDMI': ['HDMI'], 'SDI': ['SDI'],
  'ETC': ['영상ETC'], '노트북': ['노트북'], 'MONITOR': ['MONITOR'], 'TV': ['TV'],
};
const norm = (s) => String(s || '').toLowerCase().replace(/[*×]/g, 'x').replace(/[\s\-()/·"″'”]/g, '');
const normHead = (s) => norm(String(s || '').replace(/\(.*?\)/g, ''));

// 칸 글자 → 수량. 「?」·빈칸 = 모름(null), 「—」·처분·고장·판매 = 0, 「🆕 32」·「1세트」·「2 (비고…)」 → 앞 숫자
function cellNum(s) {
  const t = String(s || '').trim();
  if (!t || /^[?？]+$/.test(t)) return null;
  if (/^[–\-—]+$/.test(t) || /처분|고장|판매/.test(t)) return 0;
  const m = /(\d+)/.exec(t);
  return m ? Number(m[1]) : null;
}

// 표(행 배열) → { 정규화이름: { qty, box? } }
//  - 「세트 / 수량」 표, 「2026년」·「2026년 3월」 연도 칸 표, LED 「2026년 판 / 2026년 박스」 표
function parseTable(rows, setOnly, prefix) {
  if (rows.length < 2) return {};
  const head = rows[0].map((x) => x.trim());
  const out = {};
  const qIdx = head.indexOf('수량');
  const sIdx = head.indexOf('세트');
  if (setOnly && (qIdx < 0 || sIdx < 0)) return {};
  let nameCol = 0, qtyCols = [], boxCols = [];
  if (qIdx >= 0) { nameCol = sIdx >= 0 ? sIdx : 0; qtyCols = [qIdx]; }
  else head.forEach((h, i) => {
    if (!/^\d{4}년/.test(h)) return;
    if (/박스|box/i.test(h)) boxCols.push(i); else qtyCols.push(i);   // 「판」·「EA」·연도만 → 수량
  });
  if (!qtyCols.length) return {};
  // 열 위치와 상관없이 머리글 연도(·월)가 큰 칸부터 → 표를 최신순(왼쪽)·오래된순 어느 쪽으로 놓아도 같음
  const ym = (h) => { const m = /^(\d{4})년(?:\s*(\d{1,2})월)?/.exec(h); return m ? Number(m[1]) * 100 + Number(m[2] || 0) : 0; };
  const byNew = (cols) => cols.slice().sort((a, b) => ym(head[b]) - ym(head[a]) || b - a);
  qtyCols = byNew(qtyCols); boxCols = byNew(boxCols);
  const latestAt = (r, cols) => { for (const c of cols) { const v = cellNum(r[c]); if (v !== null) return [v, head[c]]; } return [null, '']; };
  for (const r of rows.slice(1)) {
    const name = norm((prefix ? prefix + ' ' : '') + String(r[nameCol] || '').replace(/\(비고[^)]*\)/g, ''));
    if (!name || name in out) continue;
    const [qty, qh] = latestAt(r, qtyCols);
    if (qty === null) continue;
    const v = { qty, col: qh, row: String(r[nameCol] || '').trim() };
    if (boxCols.length) { const [b, bh] = latestAt(r, boxCols); if (b !== null) { v.box = b; v.boxCol = bh; } }
    out[name] = v;
  }
  return out;
}

// 동시에 n개씩만 실행 (노션 요청 한도 지키면서 빠르게)
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
const PAR = 4;

module.exports = function createStock({ notionRequest, keys, AppError }) {
  const plain = (arr) => (arr || []).map((x) => x.plain_text).join('');
  async function children(id, key) {
    const out = []; let cursor;
    for (let i = 0; i < 10; i++) {
      const d = await notionRequest('GET', `/v1/blocks/${id}/children?page_size=100${cursor ? '&start_cursor=' + cursor : ''}`, null, key);
      out.push(...(d.results || []));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out;
  }
  // 페이지 → [{ head: 표 위 제목, rows: [[칸...]] }]
  async function readPage(pk, key) {
    const blocks = await children(PAGES[pk], key);
    const tableRows = async (b) => (await children(b.id, key)).filter((x) => x.type === 'table_row').map((x) => x.table_row.cells.map(plain));
    // 표 목록(순서·제목)을 먼저 정하고, 표 안의 줄은 동시에 읽음
    const jobs = []; let head = '';
    for (const b of blocks) {
      if (/^heading_[123]$/.test(b.type)) {
        head = plain(b[b.type].rich_text);
        if (NESTED.has(pk) && b.has_children) jobs.push({ nested: b, head });   // 토글 제목 안의 표
        continue;
      }
      if (b.type === 'table') jobs.push({ table: b, head });
    }
    const parts = await pool(jobs, PAR, async (j) => {
      if (j.table) return [{ head: j.head, rows: await tableRows(j.table) }];
      const list = []; let sub = j.head;
      for (const c of await children(j.nested.id, key)) {
        if (c.type === 'paragraph') { const t = plain(c.paragraph.rich_text).trim(); if (t) sub = t; continue; }
        if (c.type === 'table') list.push({ head: sub, table: c });
      }
      return pool(list, PAR, async (x) => ({ head: x.head, rows: await tableRows(x.table) }));
    });
    return parts.flat();
  }
  // 기준 재고표 → [{ head, rows: [[칸...]], ids: [줄 블록 id] }] (첫 줄 = 머리글)
  async function readBase(key) {
    const jobs = []; let head = '';
    for (const b of await children(BASE_PAGE, key)) {
      if (/^heading_[123]$/.test(b.type)) { head = plain(b[b.type].rich_text).trim(); continue; }
      if (b.type === 'table') jobs.push({ head, b });
    }
    return pool(jobs, PAR, async ({ head, b }) => {
      const rs = (await children(b.id, key)).filter((x) => x.type === 'table_row');
      return { head, rows: rs.map((x) => x.table_row.cells.map(plain)), ids: rs.map((x) => x.id) };
    });
  }
  // 🔗 자동 품목: 재고현황 수량이 기준 재고표 숫자와 다르면 표 칸을 고쳐 둠 (보기용 — 실패해도 제한은 재고현황 값으로 걸림)
  let syncing = false;
  async function syncBase(fixes) {
    if (syncing || !fixes.length) return;
    syncing = true;
    try {
      for (const f of fixes.slice(0, 300)) {
        const cells = f.cells.map((t) => (t ? [{ type: 'text', text: { content: t } }] : []));
        let ok = false;
        for (const key of keys.filter(Boolean).slice().reverse()) {
          try { await notionRequest('PATCH', `/v1/blocks/${f.id}`, { table_row: { cells } }, key); ok = true; break; } catch (e) {}
        }
        if (!ok) { console.error('기준 재고표 자동 숫자 고침 실패(권한?):', f.name); break; }
      }
    } finally { syncing = false; }
  }
  // 읽기 키 → 쓰기 키 순서로 시도 (재고현황 페이지에 연결된 쪽으로)
  async function readAll() {
    let lastErr;
    for (const key of keys.filter(Boolean)) {
      try {
        const res = {};
        const pks = Object.keys(PAGES);
        const [pages, base] = await Promise.all([
          pool(pks, 3, (pk) => readPage(pk, key)),
          readBase(key).catch((e) => { console.error('기준 재고표 읽기 실패(재고현황만 사용):', e.code || e.message); return null; }),
        ]);
        pks.forEach((pk, i) => { res[pk] = pages[i]; });
        res.base = base;
        return res;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new AppError('NOTION_ERROR');
  }
  let data = null, at = 0, inflight = null;
  function refresh() {
    if (inflight) return inflight;
    const t0 = Date.now();
    inflight = readAll().then((d) => { data = d; at = Date.now(); console.log(`재고표 새로 읽음 ${((at - t0) / 1000).toFixed(1)}초`); return d; })
      .catch((e) => { console.error('재고표 읽기 실패(직전 값 사용):', e.code || e.message); if (data) return data; throw e; })
      .finally(() => { inflight = null; });
    return inflight;
  }
  // 기억한 값이 있으면 오래됐어도 바로 돌려주고(기다리지 않음), 뒤에서 새로 읽음
  async function tables(fresh) {
    if (data && !fresh) { if (Date.now() - at >= CACHE_MS) refresh().catch(() => {}); return data; }
    return refresh();
  }
  // 서버가 켜질 때와 몇 분마다 미리 읽어 두기 → 누구도 노션 읽기를 기다리지 않음
  function start(ms) {
    setTimeout(() => refresh().catch(() => {}), 2000);
    setInterval(() => refresh().catch(() => {}), ms);
  }

  // 분류별로 쓸 표들을 합친 { 정규화이름: {qty, box?} } (캐시)
  let mapsFor = null, mapsAt = 0;
  function catMap(t, cat) {
    if (mapsAt !== at) { mapsFor = {}; mapsAt = at; }
    if (mapsFor[cat]) return mapsFor[cat];
    const spec = CAT[cat], out = {};
    for (const tb of t[spec.page] || []) {
      if (spec.head && !normHead(tb.head).startsWith(norm(spec.head))) continue;
      const m = parseTable(tb.rows, spec.setOnly, spec.joinHead ? tb.head : '');
      for (const [k, v] of Object.entries(m)) if (!(k in out)) out[k] = { ...v, table: tb.head };
    }
    return (mapsFor[cat] = out);
  }

  // 반출목록 품목 → { key, stock, box? } (제한 없는 품목은 빠짐)
  // detail: true → 근거(어느 재고표 · 표 · 줄 · 칸에서 왔는지)도 붙임
  async function stockLimits(t, catalog, detail) {
    const out = {};
    for (const g of catalog) {
      const spec = CAT[g.cat];
      if (!spec) continue;
      if (spec.sum) {
        const parts = (SUM[g.cat] || {})[g.name];
        if (!parts) continue;
        let total = 0, ok = true; const src = [];
        for (const part of parts) {
          if (typeof part === 'number') { total += part; src.push({ fixed: part }); continue; }
          const [h, row] = part;
          let v = null;
          for (const tb of t[spec.page] || []) {
            if (!normHead(tb.head).includes(normHead(h))) continue;
            const m = parseTable(tb.rows, false, '');
            if (norm(row) in m) { v = m[norm(row)].qty; src.push({ page: spec.page, table: tb.head, row: m[norm(row)].row, col: m[norm(row)].col, qty: v }); break; }
          }
          if (v === null) { ok = false; break; }
          total += v;
        }
        if (ok) out[g.id] = { key: `${spec.page}:${norm(g.name)}`, stock: total, ...(detail ? { src } : {}) };
        continue;
      }
      const m = catMap(t, g.cat);
      const nm = norm(ALIAS[g.name] || g.name);
      if (!(nm in m)) continue;
      // 같은 페이지라도 표(제목)가 다르면 다른 장비 (예: LAN 10m ≠ HDMI 10m). 스피커는 메인·모니터가 같은 재고를 씀
      const it = { key: `${spec.page}:${spec.head ? norm(spec.head) + ':' : ''}${nm}`, stock: m[nm].qty };
      if (typeof m[nm].box === 'number') it.box = m[nm].box;
      if (detail) it.src = [{ page: spec.page, table: m[nm].table, row: m[nm].row, col: m[nm].col, qty: m[nm].qty, ...(typeof m[nm].box === 'number' ? { box: m[nm].box, boxCol: m[nm].boxCol } : {}) }];
      out[g.id] = it;
    }
    return out;
  }

  // 반출목록 품목 → { key, stock, box? } — 재고현황(🔗 같은 이름)과 기준 재고표(✏️ 직접)를 합침
  async function limits(catalog, detail) {
    const t = await tables();
    const live = await stockLimits(t, catalog, detail);
    if (!t.base) return live;   // 기준 재고표를 못 읽으면 예전처럼 재고현황만
    const byCat = {};
    for (const g of catalog) (byCat[g.cat] ||= {})[norm(g.name)] = g;
    const out = { ...live }, fixes = [], seen = new Set();
    // 「근거」 칸 머리표: 🔗 자동 / ✏️ 직접 (뒤에 적힌 설명은 남김, 자동이면 끝의 옛 숫자는 지움)
    const mark = (r, head, tag, auto) => {
      const c = head.indexOf('근거');
      if (c < 0) return false;
      const old = String(r[c] || '').trim();
      if (old.startsWith(tag)) return false;
      let rest = old.replace(/^(🔗 재고현황 자동|✏️ 직접)\s*·?\s*/, '').replace(/^[–-]\s*$/, '');
      if (auto) rest = rest.replace(/\s*\(박스 칸 비어 있음\)/, '').replace(/\s+\d+$/, '');
      else if (rest && !rest.startsWith('12/5 계산')) rest = '12/5 계산: ' + rest;
      r[c] = rest ? `${tag} · ${rest}` : tag;
      return true;
    };
    for (const tb of t.base) {
      const cats = BASE_HEAD[tb.head];
      if (!cats || tb.rows.length < 2) continue;
      const head = tb.rows[0].map((x) => x.trim());
      const parsed = parseTable(tb.rows, false, '');
      tb.rows.forEach((r, i) => {
        if (!i) return;
        const nm = norm(String(r[0] || '').replace(/\(비고[^)]*\)/g, ''));
        if (!nm) return;
        for (const cat of cats) {
          const g = (byCat[cat] || {})[nm];
          if (!g || seen.has(g.id)) continue;
          seen.add(g.id);
          const spec = CAT[cat];
          const auto = live[g.id] && !(spec && spec.sum) && !ALIAS[g.name];
          if (auto) {
            const it = live[g.id];
            if (detail) it.base = 'auto';
            // 표 숫자 맞추기: 재고현황 칸의 연도와 같은 연도 칸 (연도 없는 「수량」 칸이면 지금 숫자가 있는 칸 → 없으면 가장 최근 연도 칸)
            const src = (it.src || [])[0] || {};
            const want = (kind, v) => {
              const yr = (/^(\d{4})년/.exec((kind === 'box' ? src.boxCol : src.col) || '') || [])[1];
              const isBox = (h) => /박스|box/i.test(h);
              const cols = head.map((h, c) => c).filter((c) => /^\d{4}년/.test(head[c]) && isBox(head[c]) === (kind === 'box'));
              if (!cols.length) return;
              let c = yr && cols.find((c) => head[c].startsWith(yr + '년'));
              if (c === undefined || c === '' || c === null) c = cols.find((c) => cellNum(r[c]) !== null);
              if (c === undefined) c = cols.slice().sort((a, b) => head[b].localeCompare(head[a]))[0];
              if (cellNum(r[c]) !== v) { r[c] = String(v); return true; }
            };
            let ch = false;
            if (!detail) {   // 근거 보기(detail) 땐 고치지 않음
              if (mark(r, head, '🔗 재고현황 자동', true)) ch = true;
              const srcQ = src.qty !== undefined ? src.qty : it.stock;
              if (want('qty', srcQ)) ch = true;
              if (typeof it.box === 'number' && want('box', it.box)) ch = true;
              if (ch) fixes.push({ id: tb.ids[i], cells: r.slice(), name: g.name });
            }
            continue;
          }
          const p = parsed[nm];
          if (!p || !(p.qty > 0)) { delete out[g.id]; continue; }   // 빈칸·0 = 제한 없음
          if (!detail && mark(r, head, '✏️ 직접', false)) fixes.push({ id: tb.ids[i], cells: r.slice(), name: g.name });
          const it = { key: live[g.id] ? live[g.id].key : `base:${cat}:${nm}`, stock: p.qty };
          if (p.box > 0) it.box = p.box;
          if (detail) { it.base = 'manual'; it.src = [{ page: 'base', table: tb.head, row: p.row, col: p.col, qty: p.qty, ...(p.box > 0 ? { box: p.box, boxCol: p.boxCol } : {}) }]; }
          out[g.id] = it;
        }
      });
    }
    if (fixes.length) syncBase(fixes).catch(() => {});
    return out;
  }

  return { limits, tables, start, _parseTable: parseTable, _cellNum: cellNum };
};

'use strict';
/*
 * 반출장비 (일정별로 가져갈 장비) — 「📦 일정별 반출장비」 DB에 줄 단위로 저장합니다.
 * 장비 종류는 「🧰 장비 목록」 DB에서 읽습니다. 두 DB 모두 쓰기 키(NOTION_WRITE_KEY) 통합이 연결되어 있어야 합니다.
 * 원본 월간일정표에는 쓰지도, 연결하지도 않습니다. 어떤 일정인지는 「일정ID」(일정 페이지 ID)·「일정명」 글자로 기록합니다.
 */
const GEAR_DS = process.env.GEAR_DATA_SOURCE_ID || '9dcadfff-d941-4595-9ae7-ae1b0ed6acfc';
const CATALOG_DS = process.env.CATALOG_DATA_SOURCE_ID || '6d0dcc9e-4baf-4c1b-93b9-322a11609cf1';
const CATALOG_CACHE_MS = 10 * 60 * 1000;
const ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const normId = (s) => String(s || '').replace(/-/g, '').toLowerCase();

module.exports = function createGear({ notionRequest, key, AppError, onChange }) {
  async function queryAll(ds, body, maxPages = 20) {
    const out = []; let cursor;
    for (let i = 0; i < maxPages; i++) {
      const b = { page_size: 100, ...body }; if (cursor) b.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${ds}/query`, b, key);
      out.push(...(d.results || []));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out;
  }
  const plain = (arr) => (arr || []).map((x) => x.plain_text).join('').trim();
  // 노션에서 미리 걸러 받기 (읽는 줄 수를 줄여 빠르게): 화면(음향/영상) · 수량이 적힌 줄
  const screenFilter = (screen) => (screen === '영상'
    ? { property: '구분', select: { equals: '영상' } }
    : { or: [{ property: '구분', select: { equals: '음향' } }, { property: '구분', select: { is_empty: true } }] });
  const hasQty = { or: [{ property: '수량', number: { greater_than: 0 } }, { property: 'BOX', number: { greater_than: 0 } }] };
  const RECENT_DAYS = 150;   // 카드 표시·예전 불러오기용: 최근 150일 안에 만든 반출 줄만

  let catalog = null, catalogAt = 0, catalogInflight = null;
  async function getCatalog() {
    if (catalog && Date.now() - catalogAt < CATALOG_CACHE_MS) return catalog;
    if (catalog) { loadCatalog().catch(() => {}); return catalog; }   // 오래된 목록은 바로 쓰고 뒤에서 새로 읽음
    return loadCatalog();
  }
  function loadCatalog() {
    if (catalogInflight) return catalogInflight;
    catalogInflight = (async () => {
      const rows = await queryAll(CATALOG_DS, { sorts: [{ timestamp: 'created_time', direction: 'ascending' }] });
      catalog = rows.map((p) => {
        const cat = p.properties?.['분류']?.select?.name || '';
        const full = plain(p.properties?.['장비명']?.title);
        const name = cat && full.startsWith(cat + ' ') ? full.slice(cat.length + 1) : full;
        return { id: normId(p.id), cat, name, full };
      }).filter((g) => g.cat && g.name);
      catalogAt = Date.now();
      return catalog;
    })().finally(() => { catalogInflight = null; });
    return catalogInflight;
  }

  const rowOf = (p) => {
    const pr = p.properties || {};
    const title = plain(pr['직접입력']?.title);
    const gear = normId(pr['장비']?.relation?.[0]?.id);
    let block = '', text = '';
    if (!gear) { const m = /^\[([a-z0-9]+)\]\s*(.*)$/.exec(title); if (m) { block = m[1]; text = m[2]; } else text = title; }
    return {
      pid: normId(p.id), gear: gear || null, block, text,
      qty: typeof pr['수량']?.number === 'number' ? pr['수량'].number : 0,
      box: typeof pr['BOX']?.number === 'number' ? pr['BOX'].number : 0,
      checked: !!pr['챙김']?.checkbox,
      note: plain(pr['note']?.rich_text),
      screen: pr['구분']?.select?.name === '영상' ? '영상' : '음향',   // 비어 있는 예전 줄은 음향
      ev: normId(plain(pr['일정ID']?.rich_text)),
    };
  };

  async function listRows(eventId) {
    const rows = await queryAll(GEAR_DS, { filter: { property: '일정ID', rich_text: { equals: eventId } } });
    return rows.map(rowOf);
  }

  // 여러 일정의 줄을 한 번에 (재고 계산용). 노션 묶음 조건 한도에 맞춰 40개씩
  async function listRowsFor(eventIds) {
    const ids = [...new Set(eventIds.map(normId))].filter((x) => ID_RE.test(x));
    const out = [];
    for (let i = 0; i < ids.length; i += 40) {
      const part = ids.slice(i, i + 40);
      const rows = await queryAll(GEAR_DS, { filter: { or: part.map((id) => ({ property: '일정ID', rich_text: { equals: id } })) } });
      out.push(...rows.map(rowOf));
    }
    return out;
  }

  // 최근 반출 줄 모아 두기 (최근 150일 · 수량 있는 줄): 카드 표시·불러오기 목록이 노션을 매번 다 훑지 않게
  //  1분 지나면 뒤에서 새로 읽고, 그동안은 갖고 있던 것을 바로 씀 (처음 한 번만 기다림)
  let recent = null, recentAt = 0, recentInflight = null;
  function loadRecent() {
    if (recentInflight) return recentInflight;
    recentInflight = (async () => {
      const since = new Date(Date.now() - RECENT_DAYS * 864e5).toISOString();
      const pages = await queryAll(GEAR_DS, { filter: { and: [{ timestamp: 'created_time', created_time: { on_or_after: since } }, hasQty] } }, 60);
      recent = pages.map((p) => ({ ...rowOf(p), name: plain(p.properties?.['일정명']?.rich_text) }));
      recentAt = Date.now();
      return recent;
    })().finally(() => { recentInflight = null; });
    return recentInflight;
  }
  async function recentRows() {
    if (!recent) return loadRecent();
    if (recentAt === 0 && recentInflight) return recentInflight;   // 방금 저장한 내용을 읽는 중이면 기다림
    if (Date.now() - recentAt > 60 * 1000) loadRecent().catch(() => {});
    return recent;
  }
  async function sourceCounts() {
    const out = { '음향': {}, '영상': {} };   // 화면별 { 일정ID: 품목 수 }
    for (const r of await recentRows()) {
      if (!r.ev || !(r.qty > 0 || r.box > 0)) continue;
      out[r.screen][r.ev] = (out[r.screen][r.ev] || 0) + 1;
    }
    return out;
  }
  // 불러오기 목록을 모아 둔 줄에서 바로 만듦 (없으면 노션 검색으로)
  async function searchRecent(screen, q, limit) {
    const byEv = new Map();
    for (const r of await recentRows()) {
      if (r.screen !== screen || !r.ev || !(r.qty > 0 || r.box > 0)) continue;
      if (q && !r.name.includes(q)) continue;
      let e = byEv.get(r.ev);
      if (!e) {
        const m = /^(\d{4}-\d{2}-\d{2})\s*(.*)$/.exec(r.name);
        e = { id: r.ev, date: m ? m[1] : '', title: m ? m[2] : r.name, count: 0, key: r.name };
        byEv.set(r.ev, e);
      }
      e.count++;
    }
    return [...byEv.values()].sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0)).slice(0, limit).map(({ key, ...e }) => e);
  }

  // 검색형 불러오기: 반출장비 DB의 「일정명」(YYYY-MM-DD 행사명)으로 찾음 → 일정별로 묶어 품목 수 셈
  //  q 없으면 일정명 내림차순(날짜 늦은 순) 최근 limit개, q 있으면 기간 상관없이 행사명에 q가 들어간 일정
  const recentCache = new Map();
  async function searchNotion(screen, q, limit) {
    const ck = `${screen}|${q}`;
    const hit = recentCache.get(ck);
    if (hit && Date.now() - hit.at < 30 * 1000) return hit.list;
    const body = { sorts: [{ property: '일정명', direction: 'descending' }] };
    const conds = [screenFilter(screen), hasQty];
    if (q) conds.push({ property: '일정명', rich_text: { contains: q } });
    body.filter = { and: conds };
    const byEv = new Map();
    let cursor;
    for (let i = 0; i < 20; i++) {   // 최대 2,000줄
      const b = { page_size: 100, ...body }; if (cursor) b.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${GEAR_DS}/query`, b, key);
      for (const p of d.results || []) {
        const r = rowOf(p);
        if (r.screen !== screen || !r.ev || !(r.qty > 0 || r.box > 0)) continue;
        let e = byEv.get(r.ev);
        if (!e) {
          if (byEv.size >= limit) continue;
          const name = plain(p.properties?.['일정명']?.rich_text);
          const m = /^(\d{4}-\d{2}-\d{2})\s*(.*)$/.exec(name);
          e = { id: r.ev, date: m ? m[1] : '', title: m ? m[2] : name, count: 0 };
          byEv.set(r.ev, e);
        }
        e.count++;
      }
      // 일정명 순서로 오므로, 목록이 다 찼고 마지막 일정의 줄을 다 센 뒤면 멈춤
      if (!d.has_more) break;
      if (byEv.size >= limit) {
        const last = [...byEv.values()].pop();
        const tail = (d.results || []).slice(-1)[0];
        if (tail && normId(plain(tail.properties?.['일정ID']?.rich_text)) !== last.id) break;
      }
      cursor = d.next_cursor;
    }
    const list = [...byEv.values()];
    recentCache.set(ck, { at: Date.now(), list });
    if (recentCache.size > 200) recentCache.clear();
    return list;
  }

  async function searchSources(screen, q, limit) {
    let list = [];
    try { list = await searchRecent(screen, q, limit); } catch (e) { list = []; }
    if (list.length >= limit || (!q && list.length)) return list;
    if (q && list.length) return list;
    return searchNotion(screen, q, limit);   // 최근 150일에 없으면 예전 기록까지 노션에서 찾음
  }

  // 같은 일정에 대한 저장은 한 줄로 세워서 처리(동시에 두 사람이 눌러도 같은 장비가 두 줄 생기지 않게)
  const locks = new Map();
  async function withLock(k, fn) {
    while (locks.has(k)) await locks.get(k).catch(() => {});
    const job = fn(); locks.set(k, job);
    try { return await job; } finally { if (locks.get(k) === job) locks.delete(k); }
  }

  // r = { pid?, gear?, block?, text?, qty, checked, note }  → 저장 후 줄 반환(수량 0이면 삭제 → null)
  // 한 줄 저장 (cat·existing을 받아서 씀 — saveRow·saveMany 공용)
  async function saveOne(eventId, r, eventTitle, cat, existing) {
    const g = r.gear ? cat.find((x) => x.id === normId(r.gear)) : null;
    if (r.gear && !g) throw new AppError('BAD_REQUEST');
    let target = r.pid ? existing.find((x) => x.pid === normId(r.pid)) : null;
    if (r.pid && !target) target = null;                       // 이미 지워진 줄이면 새로 만듦
    const screen = r.screen === '영상' ? '영상' : '음향';
    if (target && target.screen !== screen) target = null;      // 다른 화면(음향/영상)의 줄은 건드리지 않음
    if (!target && g) target = existing.find((x) => x.gear === g.id && x.screen === screen) || null; // 같은 화면·같은 장비는 한 줄로
    const qty = Math.max(0, Math.min(9999, Math.round(Number(r.qty) || 0)));
    const note = String(r.note || '').slice(0, 300);
    const box = Math.max(0, Math.min(9999, Math.round(Number(r.box) || 0)));
    const text = String(r.text || '').trim().slice(0, 100);
    const block = /^[a-z0-9]{1,12}$/.test(r.block || '') ? r.block : 'etc';
    if (!g && !text) { if (target) await notionRequest('PATCH', `/v1/pages/${target.pid}`, { in_trash: true }, key); return null; }
    if (qty === 0 && box === 0 && !note && !r.checked) {
      if (target) await notionRequest('PATCH', `/v1/pages/${target.pid}`, { in_trash: true }, key);
      return null;
    }
    const properties = {
      '직접입력': { title: [{ text: { content: g ? g.full : `[${block}] ${text}` } }] },
      '장비': { relation: g ? [{ id: g.id }] : [] },
      '수량': { number: qty },
      'BOX': { number: box },
      '챙김': { checkbox: !!r.checked },
      'note': { rich_text: note ? [{ text: { content: note } }] : [] },
      '구분': { select: { name: screen } },
    };
    let page;
    if (target) page = await notionRequest('PATCH', `/v1/pages/${target.pid}`, { properties }, key);
    else page = await notionRequest('POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: GEAR_DS },
      properties: { ...properties, '일정ID': { rich_text: [{ text: { content: eventId } }] }, '일정명': { rich_text: [{ text: { content: String(eventTitle || '').slice(0, 200) } }] } },
    }, key);
    const row = rowOf(page);
    if (!target) existing.push(row);
    return row;
  }

  async function saveRow(eventId, r, eventTitle) {
    return withLock(eventId, async () => saveOne(eventId, r, eventTitle, await getCatalog(), await listRows(eventId)));
  }

  // 여러 줄 한 번에 저장 (붙여넣기·불러오기): 목록 조회 1번, 노션 한도(초당 약 3건) 안에서 3줄씩 동시에
  // replace: { screen } 이면 저장 뒤 그 화면(음향/영상)의 나머지 기존 줄을 휴지통으로 → 통째로 바꾸기
  async function saveMany(eventId, list, eventTitle, replace) {
    return withLock(eventId, async () => {
      const cat = await getCatalog();
      const existing = await listRows(eventId);
      const before = replace ? existing.filter((x) => (x.screen || '음향') === replace.screen) : [];
      const out = new Array(list.length).fill(null);
      let i = 0;
      const worker = async () => {
        while (i < list.length) {
          const k = i++;
          try { out[k] = { ok: true, row: await saveOne(eventId, list[k], eventTitle, cat, existing) }; }
          catch (e) { out[k] = { ok: false, error: e.code || e.message }; }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (replace) {
        const keep = new Set(out.filter((x) => x && x.ok && x.row).map((x) => x.row.pid));
        const gone = before.filter((x) => !keep.has(x.pid));
        let k = 0;
        const del = async () => { while (k < gone.length) { const r = gone[k++]; try { await notionRequest('PATCH', `/v1/pages/${r.pid}`, { in_trash: true }, key); } catch (e) { console.error('기존 줄 지우기 실패', r.pid, e.code || e.message); } } };
        await Promise.all([del(), del(), del()]);
      }
      return out;
    });
  }

  // 이 일정의 줄을 모두 휴지통으로 (초기화)
  // 이 일정의 줄 중 화면이 보낸 것(pids)만 지움 → 음향 초기화가 영상 기록을 지우지 않음
  async function resetEvent(eventId, pids) {
    const want = new Set((pids || []).map(normId));
    return withLock(eventId, async () => {
      const rows = (await listRows(eventId)).filter((r) => want.has(r.pid));
      // 노션 한도(초당 약 3건) 안에서 3줄씩 동시에 지움
      let i = 0;
      const worker = async () => { while (i < rows.length) { const r = rows[i++]; await notionRequest('PATCH', `/v1/pages/${r.pid}`, { in_trash: true }, key); } };
      await Promise.all([worker(), worker(), worker()]);
      return rows.length;
    });
  }

  // 저장·초기화 뒤: 반출목록 수 캐시를 비우고 알림 (행사 카드의 🔊✅·🎬✅ 표시 갱신용)
  const changed = () => { recentAt = 0; loadRecent().catch(() => {}); if (typeof onChange === 'function') { try { onChange(); } catch (e) {} } };
  const after = (fn) => async (...a) => { try { return await fn(...a); } finally { changed(); } };
  return { warm: () => { loadRecent().catch(() => {}); loadCatalog().catch(() => {}); }, getCatalog, listRows, listRowsFor, sourceCounts, searchSources, saveRow: after(saveRow), saveMany: after(saveMany), resetEvent: after(resetEvent), isId: (s) => ID_RE.test(String(s || '')), normId };
};

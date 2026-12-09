'use strict';
/*
 * 정비일정현황 — 여러 날 정비(회사일정 포함)를 날짜마다 카드로 나누기 (1분마다)
 * - 음향정비·영상정비 데이터베이스에서 시작~종료일이 있는 일정(상위 정비가 비어 있는 원래 일정)을 찾아
 *   오늘부터 종료일까지 날짜마다 하루짜리 카드를 만듭니다. 카드의 「상위 정비」에 원래 일정을 이어 둡니다.
 * - 2주 보드는 하루짜리 카드만 보여 주고(원래 일정은 「2주칸」이 빈칸), 달력은 원래 일정만 보여 줍니다.
 * - 원래 일정의 이름·분류·상태가 바뀌면, 사람이 손대지 않은 카드(마지막 수정자 = 이 연결)도 함께 바꿉니다.
 * - 기간이 줄었거나 원래 일정이 하루 일정·휴지통이 되면, 오늘 이후의 남는 카드는 휴지통으로 옮깁니다(복구 가능).
 *   지난 날짜 카드는 건드리지 않습니다.
 */
const TITLE = '정비명', DATE = '날짜', PARENT = '상위 정비', CAT = '분류', STATE = '상태';
const MAX_DAYS = 62;
const CREATED_MEMO_MS = 10 * 60 * 1000;

const plain = (arr) => (arr || []).map((x) => x.plain_text).join('').trim();
const kstDate = (ms = Date.now()) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const toDate = (s) => (!s ? null : s.length === 10 ? s : kstDate(Date.parse(s)));
const norm = (s) => String(s || '').replace(/-/g, '').toLowerCase();
const datesBetween = (a, b) => { const out = []; for (let d = a; d <= b && out.length < MAX_DAYS; d = addDays(d, 1)) out.push(d); return out; };

function readPage(p) {
  const pr = p.properties || {};
  const d = pr[DATE] && pr[DATE].date;
  const start = d && toDate(d.start);
  const end = d && (d.end ? toDate(d.end) : start);
  return {
    id: p.id, title: plain(pr[TITLE] && pr[TITLE].title), start, end,
    parent: (pr[PARENT] && pr[PARENT].relation && pr[PARENT].relation[0] && pr[PARENT].relation[0].id) || null,
    cat: (pr[CAT] && pr[CAT].select && pr[CAT].select.name) || '',
    state: (pr[STATE] && pr[STATE].select && pr[STATE].select.name) || '',
    editor: p.last_edited_by && p.last_edited_by.id,
    trashed: !!(p.in_trash || p.archived),
  };
}
const isRange = (e) => !e.parent && !e.trashed && e.cat !== '회사일정' && e.start && e.end && e.end > e.start;   // 회사일정 사본은 나누지 않음

module.exports = function createMaintSync({ notionRequest, key, sources, log = console }) {
  let botId = null, running = null;
  const created = new Map();
  const warned = new Set();
  async function me() {
    if (!botId) botId = (await notionRequest('GET', '/v1/users/me', null, key)).id;
    return botId;
  }
  async function queryAll(ds, filter) {
    const out = []; let cursor;
    for (let i = 0; i < 20; i++) {
      const b = { page_size: 100, filter }; if (cursor) b.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${ds}/query`, b, key);
      out.push(...(d.results || []));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out;
  }
  const rt = (s) => (s ? [{ type: 'text', text: { content: String(s).slice(0, 1900) } }] : []);
  const props = (ev) => ({
    [TITLE]: { title: rt(ev.title || '제목 없음') },
    [CAT]: { select: ev.cat ? { name: ev.cat } : null },
    [STATE]: { select: ev.state ? { name: ev.state } : null },
  });
  const same = (a, b) => a.title === b.title && a.cat === b.cat && a.state === b.state;

  async function syncEvent(ds, ev, rows, today) {
    const bot = await me();
    let n = 0;
    const range = isRange(ev) && ev.end >= today ? datesBetween(ev.start < today ? today : ev.start, ev.end) : [];
    const byDate = new Map();
    for (const r of rows) { if (!byDate.has(r.start)) byDate.set(r.start, []); byDate.get(r.start).push(r); }
    for (const date of range) {
      if (byDate.has(date)) continue;
      const k = `${norm(ev.id)}:${date}`;
      if (Date.now() - (created.get(k) || 0) < CREATED_MEMO_MS) continue;
      created.set(k, Date.now());
      await notionRequest('POST', '/v1/pages', { parent: { data_source_id: ds }, properties: {
        ...props(ev), [DATE]: { date: { start: date } }, [PARENT]: { relation: [{ id: ev.id }] },
      } }, key);
      n++;
    }
    for (const r of rows) {
      if (!range.includes(r.start) || r.editor !== bot || same(r, ev)) continue;
      await notionRequest('PATCH', `/v1/pages/${r.id}`, { properties: props(ev) }, key);
      n++;
    }
    for (const [date, rs] of byDate) {
      if (date < today) continue;
      if (!range.includes(date)) { for (const r of rs) { await notionRequest('PATCH', `/v1/pages/${r.id}`, { in_trash: true }, key); n++; } continue; }
      if (rs.length > 1) {
        const keep = rs.find((r) => r.editor !== bot) || rs[0];
        for (const r of rs) if (r !== keep && r.editor === bot) { await notionRequest('PATCH', `/v1/pages/${r.id}`, { in_trash: true }, key); n++; }
      }
    }
    if (n) log.log(`정비 날별 카드 맞춤: ${ev.title} (${n}건)`);
    return n;
  }

  async function syncSource(ds) {
    const today = kstDate();
    const pages = await queryAll(ds, { property: DATE, date: { on_or_after: addDays(today, -MAX_DAYS * 2) } });
    const all = pages.map(readPage);
    const kids = new Map();
    for (const r of all) if (r.parent) { const k = norm(r.parent); if (!kids.has(k)) kids.set(k, []); kids.get(k).push(r); }
    const events = new Map(all.filter((e) => isRange(e) && e.end >= today).map((e) => [norm(e.id), e]));
    for (const [k, ev] of events) await syncEvent(ds, ev, kids.get(k) || [], today);
    for (const [k, rs] of kids) {
      if (events.has(k) || !rs.some((r) => r.start >= today)) continue;
      let ev;
      try { ev = readPage(await notionRequest('GET', `/v1/pages/${rs[0].parent}`, null, key)); }
      catch { continue; }
      if (isRange(ev) && ev.end >= today) continue;
      await syncEvent(ds, ev, rs, today);
    }
  }

  async function syncAll() {
    if (running) return running;
    running = (async () => {
      for (const ds of sources) {
        try { await syncSource(ds); warned.delete(ds); }
        catch (e) {
          if (!warned.has(ds)) log.error('정비 날별 카드 동기화 실패 (정비일정현황 페이지에 노션 연결이 있는지 확인):', ds.slice(0, 8), e.code || e.message);
          warned.add(ds);
        }
      }
      for (const [k, t] of created) if (Date.now() - t > CREATED_MEMO_MS) created.delete(k);
    })().finally(() => { running = null; });
    return running;
  }
  function start(intervalMs = 60 * 1000) {
    setTimeout(() => syncAll().catch(() => {}), 8 * 1000).unref();
    setInterval(() => syncAll().catch(() => {}), intervalMs).unref();
  }
  return { syncAll, start, readPage, isRange };
};

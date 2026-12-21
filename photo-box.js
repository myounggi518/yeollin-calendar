'use strict';
/*
 * 📸 사진보관함 붙이기 (행사현장사진 → 사진보관함)
 * - 행사 일정마다 「📸 사진보관함」 하위 페이지를 하나 둡니다. 예전 「행사현장사진」 페이지가 있으면 이름만 바꿉니다(사진은 그대로).
 * - 보관함 페이지 맨 위에 「크게 열기」 링크 한 줄 + 보관함 화면(/app/photos?event=)을 넣습니다. 사진은 이 페이지 안에 저장됩니다.
 * - 예전 회색 안내 상자("현장 사진을 이 페이지에 올려주세요")는 지웁니다. 상자 안에 사진이 들어 있으면 지우지 않고 글만 바꿉니다.
 * - 없는 일정에는 새로 만듭니다. 날별 근무 줄·휴무·검사 일정은 건드리지 않습니다(사진은 상위 행사 한 곳).
 * - 처음 켜질 때 PHOTO_BOX_SINCE(기본 2026-10-21) 이후 일정을 한 번 모두 살피고, 그 뒤로는 2분마다 최근·앞으로 일정을 살핍니다.
 * 처음 살필 때 사진 수도 세어 제목에 「사진보관함 · n장」으로 붙입니다(지난 일정 포함). 오늘 이후 일정은 file-count.js가 계속 맞춥니다.
 * 끄려면 PHOTO_BOX=off
 */
const TITLE = '일정명 / Tasks', DATE = '날짜', KIND = '구분', PARENT = '상위 행사';
const KIND_DAY = '일일근무';
const BOX = '사진보관함';
const SUB_RE = /^(?:📸\s*)?(?:사진보관함|행사\s?현장사진)/;
const OLD_GUIDE = '현장 사진을 이 페이지에 올려';
const NEW_GUIDE = '사진은 위 보관함에서 올리고 한꺼번에 받을 수 있어요. 이 상자 안 사진도 보관함에 함께 보여요.';

const plain = (arr) => (arr || []).map((x) => x.plain_text).join('').trim();
const kstDate = (ms = Date.now()) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const norm = (s) => String(s || '').replace(/-/g, '').toLowerCase();
const rt = (s, url) => [{ type: 'text', text: url ? { content: s, link: { url } } : { content: s } }];
const FILE_TYPES = new Set(['image', 'file', 'pdf', 'video', 'audio']);
const NEST = new Set(['callout', 'toggle', 'column_list', 'column', 'quote', 'synced_block', 'bulleted_list_item', 'numbered_list_item', 'paragraph']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = function createPhotoBox({ notionRequest, key, sources, baseUrl, since = '2026-10-21', log = console }) {
  const done = new Set();   // 이번 서버 실행 중에 이미 맞춘 행사 id
  const embeds = new Map(); // 행사 id → { id: 보관함 화면(embed) 블록 id, at: 처음 본 시각 } — 노션 앱에서 크기 키우기용
  const BOX_RE = /\/app\/photos\?event=/;
  const note = (eid, b, at) => { if (b && !embeds.has(eid)) embeds.set(eid, { id: b.id, at: at || b.created_time }); };
  let running = null;

  const boxUrl = (eventId) => `${baseUrl}/app/photos?event=${norm(eventId)}`;
  async function children(id, max = 300) {
    const out = []; let cursor;
    do {
      const d = await notionRequest('GET', `/v1/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`, null, key);
      out.push(...(d.results || []));
      cursor = d.has_more ? d.next_cursor : null;
    } while (cursor && out.length < max);
    return out;
  }
  async function queryEvents(ds, from) {
    const out = []; let cursor;
    const filter = { property: DATE, date: { on_or_after: from } };
    for (let i = 0; i < 30; i++) {
      const b = { page_size: 100, filter }; if (cursor) b.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${ds}/query`, b, key);
      out.push(...(d.results || []));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out.filter((p) => {
      const pr = p.properties || {};
      const title = plain(pr[TITLE] && pr[TITLE].title);
      const kind = (pr[KIND] && pr[KIND].select && pr[KIND].select.name) || '';
      const rel = pr[PARENT] && pr[PARENT].relation;
      return title && kind !== KIND_DAY && !(rel && rel.length) && !title.includes('휴무') && !title.includes('검사');
    });
  }
  const topBlocks = (eventId) => [
    { type: 'paragraph', paragraph: { rich_text: rt('📸 사진보관함 크게 열기 — 사진 올리기 · 한꺼번에 저장 · 지우기', boxUrl(eventId)) } },
    { type: 'embed', embed: { url: boxUrl(eventId) } },
  ];

  // 행사 하나: 보관함 페이지 확인·이름 바꾸기·화면 넣기. 바꾼 게 있으면 true
  async function ensure(ev) {
    const eid = norm(ev.id);
    const kids = await children(ev.id);
    const subs = kids.filter((b) => b.type === 'child_page' && SUB_RE.test((b.child_page && b.child_page.title) || ''));
    let changed = false;
    let sub = subs[0];
    if (!sub) {
      const meet = kids.find((b) => b.type === 'child_page' && ((b.child_page && b.child_page.title) || '').startsWith('사전미팅'));
      const body = { parent: { type: 'page_id', page_id: ev.id }, icon: { type: 'emoji', emoji: '📸' }, properties: { title: { title: rt(BOX) } }, children: topBlocks(eid) };
      let r;
      if (meet) { try { r = await notionRequest('POST', '/v1/pages', { ...body, position: { type: 'after_block', after_block: { id: meet.id } } }, key); } catch { r = null; } }
      if (!r) r = await notionRequest('POST', '/v1/pages', body, key);
      try { note(eid, (await children(r.id, 10)).find((b) => b.type === 'embed'), new Date().toISOString()); } catch { /* 다음에 다시 */ }
      log.log(`사진보관함 만듦: ${plain(ev.properties[TITLE].title)}`);
      return true;
    }
    const title = (sub.child_page && sub.child_page.title) || '';
    const inner = await children(sub.id, 300);
    // 사진 수를 세어 제목에 붙임 (지난 일정 포함, 처음 살필 때 한 번)
    let n = 0;
    const count = async (list, depth) => { for (const b of list) { if (FILE_TYPES.has(b.type)) n++; else if (b.has_children && NEST.has(b.type) && depth < 2) await count(await children(b.id, 300), depth + 1); } };
    await count(inner, 0);
    const want = n > 0 ? `${BOX} · ${n}장` : BOX;
    if (title !== want) {
      await notionRequest('PATCH', `/v1/pages/${sub.id}`, { icon: { type: 'emoji', emoji: '📸' }, properties: { title: { title: rt(want) } } }, key);
      changed = true;
    }
    const box = inner.slice(0, 6).find((b) => b.type === 'embed' && BOX_RE.test((b.embed && b.embed.url) || ''));
    if (box) note(eid, box);
    else {
      let r;
      try { r = await notionRequest('PATCH', `/v1/blocks/${sub.id}/children`, { children: topBlocks(eid), position: { type: 'start' } }, key); }
      catch { r = await notionRequest('PATCH', `/v1/blocks/${sub.id}/children`, { children: topBlocks(eid) }, key); }
      note(eid, ((r && r.results) || []).find((b) => b.type === 'embed'), new Date().toISOString());
      changed = true;
    }
    for (const b of inner) {
      if (b.type !== 'callout' || !plain(b.callout && b.callout.rich_text).includes(OLD_GUIDE)) continue;
      if (b.has_children) await notionRequest('PATCH', `/v1/blocks/${b.id}`, { callout: { rich_text: rt(NEW_GUIDE) } }, key);
      else await notionRequest('DELETE', `/v1/blocks/${b.id}`, null, key);
      changed = true;
    }
    if (changed) log.log(`사진보관함 맞춤: ${plain(ev.properties[TITLE].title)}`);
    return changed;
  }

  async function run(from) {
    if (running) return running;
    running = (async () => {
      let n = 0;
      for (const ds of sources) {
        let events;
        try { events = await queryEvents(ds, from); }
        catch (e) { log.error('사진보관함: 일정 조회 실패:', String(ds).slice(0, 8), e.code || e.message); continue; }
        for (const ev of events) {
          if (ev.in_trash || ev.archived || done.has(ev.id)) continue;
          try { if (await ensure(ev)) n++; done.add(ev.id); }
          catch (e) { log.error('사진보관함 맞춤 실패:', ev.id, e.code || e.message); }
          await sleep(250);
        }
      }
      return n;
    })().finally(() => { running = null; });
    return running;
  }

  let backfilled = false;
  function start(intervalMs = 2 * 60 * 1000) {
    setTimeout(() => run(since).then((n) => { backfilled = true; log.log(`사진보관함: 처음 살피기 끝 (${n}개 바꿈)`); }).catch(() => {}), 40 * 1000).unref();
    setInterval(() => { if (backfilled) run(addDays(kstDate(), -3)).catch(() => {}); }, intervalMs).unref();
  }
  // 보관함 화면 블록 목록 (노션 공개 API로는 크기를 못 바꿔서, 노션에 로그인된 브라우저 예약 작업이 이 목록으로 크기를 키움)
  const embedList = (days) => {
    const since = days ? Date.now() - days * 864e5 : 0;
    return [...embeds.entries()].filter(([, v]) => !since || Date.parse(v.at) >= since).map(([event, v]) => ({ event, embed: v.id, at: v.at }));
  };
  return { start, run, ensure, embedList, status: () => ({ backfilled, done: done.size, embeds: embeds.size }) };
};

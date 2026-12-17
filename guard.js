'use strict';
/*
 * 메인페이지 지킴이 (2026-12-17 명기님 요청)
 * 휴대폰에서 근무 카드를 길게 눌러 끌다가 일정이 메인페이지(주)열린기획) 안으로 떨어지는 일이 잦아서,
 * 10분마다 메인페이지를 살펴보고 「원래 근무 DB 일정이었던 페이지」만 근무 DB로 되돌린 뒤
 * 그 일정에 댓글로 명기님께 알림을 보냅니다. 메인에 일부러 만든 다른 페이지는 건드리지 않습니다.
 * 메인 블록 순서 꼬임은 노션 API로 옮길 수 없어서, Claude 예약 작업(매시간)이 맡습니다.
 * 끄려면 MAIN_GUARD=off
 */
module.exports = function createGuard({ notionRequest, writeKey, readKey, dataSourceId, mainPageId, notifyUserId, moveVersion }) {
  const KST = 9 * 3600 * 1000;
  const ymd = (ms) => new Date(ms + KST).toISOString().slice(0, 10);
  const norm = (id) => String(id || '').replace(/-/g, '');
  const rowIds = new Set();          // 근무 DB 일정 id (최근 것 위주, 한번 본 id는 계속 기억)
  const last = { at: null, moved: [], error: null };

  async function refreshRows() {
    let cursor;
    for (let i = 0; i < 20; i++) {
      const body = { page_size: 100, filter: { and: [
        { property: '날짜', date: { on_or_after: ymd(Date.now() - 45 * 86400000) } },
        { property: '날짜', date: { on_or_before: ymd(Date.now() + 120 * 86400000) } },
      ] } };
      if (cursor) body.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${dataSourceId}/query`, body, writeKey);
      for (const p of d.results || []) rowIds.add(norm(p.id));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
  }

  // 메인페이지 안(상자·토글 속 3단계까지)의 하위 페이지 블록 찾기
  async function childPages(blockId, depth, key, out) {
    let cursor;
    for (let i = 0; i < 10; i++) {
      const q = `?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`;
      const d = await notionRequest('GET', `/v1/blocks/${blockId}/children${q}`, null, key);
      for (const b of d.results || []) {
        if (b.type === 'child_page') out.push({ id: b.id, title: (b.child_page && b.child_page.title) || '' });
        else if (b.has_children && depth < 3 && ['callout', 'toggle', 'column_list', 'column', 'quote', 'synced_block'].includes(b.type)
          || (b.has_children && depth < 3 && b.type && b.type.startsWith('heading') && b[b.type] && b[b.type].is_toggleable)) {
          await childPages(b.id, depth + 1, key, out);
        }
      }
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out;
  }

  async function notify(pageId, title) {
    if (!readKey || !notifyUserId) return;
    const rich = [
      { type: 'text', text: { content: `🔁 메인페이지로 빠져나와 있던 일정 「${title}」을(를) 근무 DB로 자동으로 되돌렸어요 (서버 자동 복구)\n` } },
      { type: 'mention', mention: { type: 'user', user: { id: notifyUserId } } },
    ];
    try { await notionRequest('POST', '/v1/comments', { parent: { page_id: pageId }, rich_text: rich }, readKey); }
    catch (e) { console.error('지킴이 알림 실패', e.code || e.message); }
  }

  let running = false;
  async function run() {
    if (running) return; running = true;
    const moved = [];
    try {
      await refreshRows();
      let pages;
      try { pages = await childPages(mainPageId, 0, writeKey, []); }
      catch (e) { pages = await childPages(mainPageId, 0, readKey, []); }
      for (const p of pages) {
        if (!rowIds.has(norm(p.id))) continue;          // 원래 근무 일정이었던 페이지만
        try {
          await notionRequest('POST', `/v1/pages/${p.id}/move`, { parent: { type: 'data_source_id', data_source_id: dataSourceId } }, writeKey, 0, moveVersion);
          moved.push(p.title || p.id);
          console.log(`지킴이: 메인으로 빠진 일정 되돌림 — ${p.title} (${p.id})`);
          await notify(p.id, p.title || '제목 없음');
        } catch (e) { console.error('지킴이: 되돌리기 실패', p.id, e.code || e.message); }
      }
      last.error = null;
    } catch (e) {
      last.error = e.code || e.message;
      console.error('지킴이 실행 실패:', last.error);
    } finally {
      last.at = new Date().toISOString();
      if (moved.length) last.moved = moved;
      running = false;
    }
  }
  const start = (ms) => { setTimeout(run, 40 * 1000).unref(); setInterval(run, ms).unref(); };
  return { run, start, status: () => ({ ...last, known: rowIds.size }) };
};

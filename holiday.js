'use strict';
/*
 * 휴무 카드 빨간 띠 (2026-12-08 명기님 요청)
 * 근무 DB에서 「정렬_휴무」=1(휴무)인 어제 이후 일정에 「휴무표지」 칸으로 빨간 그림(/holiday-red.png)을 넣고,
 * 휴무가 아니게 바뀐 일정에서는 그림을 뺍니다. 메인 오늘·내일 근무배치 갤러리가 이 칸을 카드 표지로 씁니다.
 * 끄려면 HOLIDAY_COVER=off
 */
module.exports = function createHoliday({ notionRequest, writeKey, dataSourceId, baseUrl }) {
  const IMG = `${baseUrl}/holiday-red.png`;
  const KST = 9 * 3600 * 1000;
  const ymd = (ms) => new Date(ms + KST).toISOString().slice(0, 10);

  async function queryAll(filter) {
    const out = []; let cursor;
    for (let i = 0; i < 10; i++) {
      const body = { page_size: 100, filter };
      if (cursor) body.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${dataSourceId}/query`, body, writeKey);
      out.push(...(d.results || []));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out;
  }
  const setCover = (id, on) => notionRequest('PATCH', `/v1/pages/${id}`, {
    properties: { '휴무표지': { files: on ? [{ type: 'external', name: '휴무', external: { url: IMG } }] : [] } },
  }, writeKey);

  let running = false;
  async function run() {
    if (running) return; running = true;
    let added = 0, removed = 0;
    try {
      const since = ymd(Date.now() - 86400000);
      const need = await queryAll({ and: [
        { property: '정렬_휴무', formula: { number: { equals: 1 } } },
        { property: '날짜', date: { on_or_after: since } },
        { property: '휴무표지', files: { is_empty: true } },
      ] });
      for (const p of need) { try { await setCover(p.id, true); added++; } catch (e) { console.error('휴무표지 넣기 실패', p.id, e.code || e.message); } }
      const wrong = await queryAll({ and: [
        { property: '휴무표지', files: { is_not_empty: true } },
        { property: '정렬_휴무', formula: { number: { does_not_equal: 1 } } },
      ] });
      for (const p of wrong) { try { await setCover(p.id, false); removed++; } catch (e) { console.error('휴무표지 빼기 실패', p.id, e.code || e.message); } }
      if (added || removed) console.log(`휴무표지: 넣음 ${added} · 뺌 ${removed}`);
    } catch (e) { console.error('휴무표지 확인 실패:', e.code || e.message); }
    finally { running = false; }
  }
  const start = (ms) => { setTimeout(run, 20 * 1000).unref(); setInterval(run, ms).unref(); };
  return { run, start };
};

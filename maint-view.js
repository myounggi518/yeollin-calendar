'use strict';
/*
 * 정비 전용 화면(/maint) 자료 — 읽기만 합니다.
 *  - 회사일정: 근무 DB(월간일정표)에서 메인 주간일정과 같은 기준으로 가져옴
 *    (날별 근무 줄이 있는 기간 행사는 행사 줄 대신 날별 줄을 씀). 제목·근무자·출근시간·장소·차량.
 *  - 정비: 팀별 정비 DB에서 원래 일정만(날별 카드·회사일정 사본 제외).
 */
const TEAMS = {
  sound: { name: '음향', ds: process.env.MAINT_SOUND_DS || '424d2f7f-5131-8191-b822-000bf86fdc30' },
  video: { name: '영상', ds: process.env.MAINT_VIDEO_DS || '424d2f7f-5131-81a8-b089-000b5418da90' },
};
const KST = 9 * 3600e3;
const toKst = (s) => (!s ? null : s.length === 10 ? s : new Date(Date.parse(s) + KST).toISOString().slice(0, 10));
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const plain = (a) => (a || []).map((x) => x.plain_text).join('').trim();
const text = (p) => {
  if (!p) return '';
  if (Array.isArray(p.multi_select)) return p.multi_select.map((o) => o.name).join(' ');
  if (p.select) return p.select.name || '';
  if (p.status) return p.status.name || '';
  if (Array.isArray(p.rich_text)) return plain(p.rich_text);
  if (Array.isArray(p.title)) return plain(p.title);
  if (Array.isArray(p.people)) return p.people.map((u) => u.name || '').filter(Boolean).join(' ');
  return '';
};
const color = (p) => { const o = p && (p.select || p.status); return (o && o.color) || 'default'; };

module.exports = function createMaintView({ notionRequest, readKey, writeKey, companyDs, AppError, cacheMs = 60 * 1000 }) {
  const cache = new Map();
  async function queryAll(ds, filter, keys) {
    let lastErr;
    for (const key of keys.filter(Boolean)) {
      try {
        const out = []; let cursor;
        for (let i = 0; i < 15; i++) {
          const b = { page_size: 100, filter }; if (cursor) b.start_cursor = cursor;
          const d = await notionRequest('POST', `/v1/data_sources/${encodeURIComponent(ds)}/query`, b, key);
          out.push(...(d.results || []));
          if (!d.has_more) break;
          cursor = d.next_cursor;
        }
        return out;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new AppError('NOTION_ERROR');
  }
  const range = (from, to) => ({ and: [
    { property: '날짜', date: { on_or_after: addDays(from, -62) } },
    { property: '날짜', date: { on_or_before: to } },
  ] });

  async function company(from, to) {
    const pages = await queryAll(companyDs, range(from, to), [readKey, writeKey]);
    const out = [];
    for (const p of pages) {
      const pr = p.properties || {};
      const d = pr['날짜'] && pr['날짜'].date;
      if (!d || !d.start) continue;
      const start = toKst(d.start), end = d.end ? toKst(d.end) : start;
      if (end < from || start > to) continue;
      const kids = ['근무 (상위 행사)에 관계됨', '날별 근무'].some((k) => pr[k] && (pr[k].relation || []).length > 0);
      if (kids) continue;   // 날별 줄이 있는 행사는 날별 줄로 보여 줌
      const title = text(pr['일정명 / Tasks']) || '제목 없음';
      out.push({
        title, start, end: end < start ? start : end,
        workers: text(pr['근무자']), time: text(pr['출근시간']), place: text(pr['장소']), cars: text(pr['이용 차량']),
        cat: text(pr['업무속성']), catColor: color(pr['업무속성']),
        off: /휴무/.test(title) || !!text(pr['개인휴무']),
      });
    }
    return out;
  }
  async function maint(team, from, to) {
    const pages = await queryAll(TEAMS[team].ds, range(from, to), [readKey, writeKey]);
    const out = [];
    for (const p of pages) {
      const pr = p.properties || {};
      const d = pr['날짜'] && pr['날짜'].date;
      if (!d || !d.start) continue;
      if ((pr['상위 정비'] && (pr['상위 정비'].relation || []).length) > 0) continue;
      const cat = text(pr['분류']);
      if (cat === '회사일정') continue;
      const start = toKst(d.start), end = d.end ? toKst(d.end) : start;
      if (end < from || start > to) continue;
      out.push({
        title: text(pr['정비명']) || '제목 없음', start, end: end < start ? start : end, url: p.url,
        cat, catColor: color(pr['분류']), state: text(pr['상태']), people: text(pr['정비인원'] || pr['담당자']), memo: text(pr['메모']).slice(0, 200),
      });
    }
    return out;
  }
  async function load(team, from, to) {
    if (!TEAMS[team]) throw new AppError('BAD_REQUEST');
    const k = `${team}:${from}:${to}`;
    const c = cache.get(k);
    if (c && Date.now() - c.at < cacheMs) return c.data;
    const [co, ma] = await Promise.all([company(from, to), maint(team, from, to)]);
    const data = { team, teamName: TEAMS[team].name, from, to, company: co, maint: ma, fetchedAt: new Date().toISOString() };
    cache.set(k, { data, at: Date.now() });
    if (cache.size > 50) cache.delete(cache.keys().next().value);
    return data;
  }
  // 2주 보기 칸의 「+ 추가」: 정비명과 날짜만 넣어 새 정비 일정을 만듦
  async function add(team, date, title) {
    if (!TEAMS[team]) throw new AppError('BAD_REQUEST');
    if (!writeKey) throw new AppError('NOT_CONFIGURED');
    const p = await notionRequest('POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: TEAMS[team].ds },
      properties: {
        '정비명': { title: title ? [{ text: { content: title } }] : [] },
        '날짜': { date: { start: date } },
      },
    }, writeKey);
    for (const k of [...cache.keys()]) if (k.startsWith(team + ':')) cache.delete(k);
    return { id: p.id, url: p.url };
  }
  return { load, add, TEAMS };
};

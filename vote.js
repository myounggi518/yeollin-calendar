'use strict';
/*
 * 🗳️ 투표 게시판 — 「🗳️ 투표 목록」(주제·마감일·만든 사람·결과 알림)과
 * 「🗳️ 투표 선택지」(선택지·투표(관계)·투표자(이름 글자)·득표) 두 DB를 씁니다.
 * 두 DB 모두 쓰기 키(NOTION_WRITE_KEY) 통합이 연결되어 있어야 합니다.
 * - 1인 1표: 같은 투표에서 다른 선택지를 누르면 앞에 고른 표는 자동 취소, 같은 걸 다시 누르면 취소
 * - 마감일이 지나면(그날 밤 12시) 투표를 막고, 결과를 직원 모두에게 알림(멘션 댓글, 멘션은 남겨 둠)
 * - 새 투표를 만들면 직원 모두에게 알림
 * VOTE_NOTIFY=all 이 아니면(테스트 중) 알림은 만든 사람 본인에게만 갑니다.
 */
const POLLS_DS = process.env.VOTE_POLLS_DS || '42cd2f7f-5131-81db-ac6c-000be7960f21';
const OPTIONS_DS = process.env.VOTE_OPTIONS_DS || '42cd2f7f-5131-8154-8e06-000bfce434a2';
const NOTIFY_ALL = process.env.VOTE_NOTIFY === 'all';
const HIDE_MENTIONS = process.env.VOTE_NOTIFY_HIDE === 'on';
const CACHE_MS = 10 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const ID_RE = /^[0-9a-f]{32}$/;
const normId = (s) => String(s || '').replace(/-/g, '').toLowerCase();
const plain = (arr) => (arr || []).map((x) => x.plain_text).join('').trim();
const todayKst = () => new Date(Date.now() + KST_OFFSET_MS).toISOString().slice(0, 10);
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const cleanText = (s, n) => String(s || '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);
// 링크: [{label, url}] ↔ 노션 글자 「이름 | 주소」 한 줄에 하나
function cleanLinks(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    let url = clean(x && x.url, 800);
    if (!url) continue;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) continue; url = u.href; } catch { continue; }
    out.push({ label: clean(x.label, 30).replace(/\|/g, '/'), url });
    if (out.length >= 6) break;
  }
  return out;
}
const linksToText = (links) => links.map((l) => `${l.label} | ${l.url}`).join('\n');
const textToLinks = (t) => String(t || '').split('\n').map((line) => {
  const i = line.lastIndexOf(' | ');
  return i >= 0 ? { label: line.slice(0, i).trim(), url: line.slice(i + 3).trim() } : { label: '', url: line.trim() };
}).filter((l) => /^https?:\/\//i.test(l.url));
const rt = (t) => (t ? chunks(t).map((c) => ({ text: { content: c } })) : []);
const chunks = (t) => { const a = []; for (let i = 0; i < t.length; i += 1900) a.push(t.slice(i, i + 1900)); return a; };

module.exports = function createVote({ notionRequest, writeKey, readKey, staff, AppError, baseUrl, commentVersion, hideMs }) {
  // 투표할 수 있는 사람 (이름 고르기 목록) — 명기님 지정 순서 (2026-12-04)
  const authors = (process.env.VOTE_NAMES || '정성훈,양정모,이득영,안준용,정명기,조인기,정덕수,윤상묵,김상연,김광헌,이영범,김영인')
    .split(',').map((x) => x.trim()).filter(Boolean);
  // 투표 알림 받는 노션 계정 (투표자 12명 + 회사 계정). 반출목록 알림 명단과 따로 — 정성훈·김광헌 포함 (명기님 요청 2026-12-04)
  const VOTE_IDS = {
    '정성훈': '406d872b-594c-81a4-b006-000257167e7c', '김광헌': '408d872b-594c-817c-929a-00021399fd79',
    '이득영': 'ee67a09c-194e-4359-87c0-52824f1f049c',
    ...Object.fromEntries(staff.map(([n, id]) => [n, id])),
  };
  const notifyStaff = [...authors.filter((n) => VOTE_IDS[n]).map((n) => [n, VOTE_IDS[n]]),
    ...staff.filter((x) => x[2]).map(([n, id]) => [n, id])];   // 회사 계정(열린기획)도 받음

  async function queryAll(ds, body) {
    const out = []; let cursor;
    for (let i = 0; i < 10; i++) {
      const b = { page_size: 100, ...body }; if (cursor) b.start_cursor = cursor;
      const d = await notionRequest('POST', `/v1/data_sources/${ds}/query`, b, writeKey);
      out.push(...(d.results || []));
      if (!d.has_more) break;
      cursor = d.next_cursor;
    }
    return out;
  }

  const pollOf = (p) => {
    const pr = p.properties || {};
    const deadline = pr['마감일']?.date?.start ? pr['마감일'].date.start.slice(0, 10) : '';
    return {
      id: normId(p.id), title: plain(pr['주제']?.title) || '(제목 없음)', deadline,
      creator: plain(pr['만든 사람']?.rich_text), notified: !!pr['결과 알림']?.checkbox,
      notifyTo: plain(pr['알림 대상']?.rich_text).split(',').map((x) => x.trim()).filter(Boolean),
      desc: (pr['설명']?.rich_text || []).map((x) => x.plain_text).join(''), links: textToLinks((pr['링크']?.rich_text || []).map((x) => x.plain_text).join('')),
      created: p.created_time, closed: !!deadline && deadline < todayKst(), options: [],
    };
  };
  const optionOf = (p) => {
    const pr = p.properties || {};
    const names = plain(pr['투표자']?.rich_text).split(',').map((x) => x.trim()).filter(Boolean);
    return {
      id: normId(p.id), title: plain(pr['선택지']?.title) || '(이름 없음)',
      poll: normId(pr['투표']?.relation?.[0]?.id), voterIds: names,
      voters: names, created: p.created_time,
    };
  };

  let cache = null, cacheAt = 0, inflight = null;
  const invalidate = () => { cache = null; };
  async function load() {
    if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
    if (inflight) return inflight;
    inflight = (async () => {
      const [pp, oo] = await Promise.all([
        queryAll(POLLS_DS, { sorts: [{ timestamp: 'created_time', direction: 'descending' }] }),
        queryAll(OPTIONS_DS, { sorts: [{ timestamp: 'created_time', direction: 'ascending' }] }),
      ]);
      const polls = pp.map(pollOf);
      const byId = Object.fromEntries(polls.map((p) => [p.id, p]));
      for (const o of oo.map(optionOf)) if (byId[o.poll]) byId[o.poll].options.push(o);
      cache = { polls }; cacheAt = Date.now();
      return cache;
    })().finally(() => { inflight = null; });
    return inflight;
  }
  const publicPoll = (p) => ({
    left: authors.filter((n) => !p.options.some((o) => o.voterIds.includes(n))),
    id: p.id, title: p.title, deadline: p.deadline, creator: p.creator, closed: p.closed, desc: p.desc, links: p.links, notifyTo: p.notifyTo,
    options: p.options.map((o) => ({ id: o.id, title: o.title, voters: o.voters })),
  });
  async function list() {
    const d = await load();
    return { names: authors, admins: ADMINS, today: todayKst(), polls: d.polls.map(publicPoll) };
  }

  // 투표는 한 줄로 세워 처리 (동시에 눌러도 1인 1표가 깨지지 않게)
  let chain = Promise.resolve();
  const locked = (fn) => { const job = chain.then(fn, fn); chain = job.catch(() => {}); return job; };

  function cast(optionId, name) {
    return locked(async () => {
      const uid = name;   // 투표자는 이름 글자로 저장 (사람 속성은 통합 권한 문제로 쓰지 않음)
      if (!authors.includes(name) || !ID_RE.test(optionId)) throw new AppError('BAD_REQUEST');
      invalidate();
      const d = await load();
      const poll = d.polls.find((p) => p.options.some((o) => o.id === optionId));
      if (!poll) throw new AppError('BAD_REQUEST');
      if (poll.closed) throw new AppError('VOTE_CLOSED');
      const target = poll.options.find((o) => o.id === optionId);
      const had = target.voterIds.includes(uid);
      const changes = [];
      for (const o of poll.options) {
        const has = o.voterIds.includes(uid);
        const want = o.id === optionId ? !had : false;
        if (has !== want) changes.push([o, want ? [...o.voterIds, uid] : o.voterIds.filter((x) => x !== uid)]);
      }
      for (const [o, ids] of changes) {
        await notionRequest('PATCH', `/v1/pages/${o.id}`, { properties: {
          '투표자': { rich_text: ids.length ? [{ text: { content: ids.join(', ') } }] : [] },
          '득표': { number: ids.length },
        } }, writeKey);
      }
      invalidate();
      return { voted: !had };
    });
  }

  async function addOption(pollId, title) {
    title = clean(title, 60);
    if (!ID_RE.test(pollId) || !title) throw new AppError('BAD_REQUEST');
    const d = await load();
    const poll = d.polls.find((p) => p.id === pollId);
    if (!poll) throw new AppError('BAD_REQUEST');
    if (poll.closed) throw new AppError('VOTE_CLOSED');
    if (poll.options.some((o) => o.title === title)) throw new AppError('VOTE_DUP');
    if (poll.options.length >= 30) throw new AppError('BAD_REQUEST');
    await notionRequest('POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: OPTIONS_DS },
      properties: { '선택지': { title: [{ text: { content: title } }] }, '투표': { relation: [{ id: pollId }] } },
    }, writeKey);
    invalidate();
  }

  // 설명·링크 고치기 (만든 사람만)
  async function editInfo(pollId, name, desc, links) {
    if (!ID_RE.test(pollId)) throw new AppError('BAD_REQUEST');
    const d = await load();
    const poll = d.polls.find((p) => p.id === pollId);
    if (!poll) throw new AppError('BAD_REQUEST');
    if (poll.creator !== name) throw new AppError('VOTE_NOT_OWNER');
    desc = cleanText(desc, 1500); links = cleanLinks(links);
    await notionRequest('PATCH', `/v1/pages/${pollId}`, { properties: { '설명': { rich_text: rt(desc) }, '링크': { rich_text: rt(linksToText(links)) } } }, writeKey);
    invalidate();
  }

  const pick = (names) => {
    const want = new Set((Array.isArray(names) ? names : []).map((x) => String(x).trim()));
    return notifyStaff.filter(([n]) => want.has(n) && authors.includes(n));
  };
  // 🗑️ 투표 삭제 (만든 사람 + 관리자 정명기) — 노션 휴지통으로 (30일 안에 되살리기 가능)
  const ADMINS = (process.env.VOTE_ADMINS || '정명기').split(',').map((x) => x.trim());
  async function deletePoll(pollId, name) {
    if (!ID_RE.test(pollId)) throw new AppError('BAD_REQUEST');
    invalidate();
    const d = await load();
    const p = d.polls.find((x) => x.id === pollId);
    if (!p) throw new AppError('BAD_REQUEST');
    if (p.creator !== name && !ADMINS.includes(name)) throw new AppError('VOTE_NOT_OWNER_DEL');
    for (const o of p.options) {
      try { await notionRequest('PATCH', `/v1/pages/${o.id}`, { in_trash: true }, writeKey); }
      catch (e) { console.error('선택지 삭제 실패', o.id, e.code || e.message); }
    }
    await notionRequest('PATCH', `/v1/pages/${pollId}`, { in_trash: true }, writeKey);
    invalidate();
    console.log(`투표 삭제: ${p.title} by ${name}`);
  }

  // ── 알림: 투표 페이지에 댓글 + 멘션 → hideMs 뒤 멘션 지움 ──
  async function notify(pageId, head, creator, only) {
    const targets = only || (NOTIFY_ALL ? notifyStaff : notifyStaff.filter(([n]) => n === creator));
    if (!targets.length) return;
    const rich = [{ type: 'text', text: { content: head + '\n' } }];
    targets.forEach(([, id], i) => {
      rich.push({ type: 'mention', mention: { type: 'user', user: { id } } });
      if (i < targets.length - 1) rich.push({ type: 'text', text: { content: ' ' } });
    });
    let c, key = readKey;
    for (const k of [readKey, writeKey].filter(Boolean)) {
      try { c = await notionRequest('POST', '/v1/comments', { parent: { page_id: pageId }, rich_text: rich }, k); key = k; break; }
      catch (e) { if (k === writeKey || !readKey) throw e; }
    }
    // 멘션은 지우지 않음 — 지우면 노션이 아직 안 보낸 푸시가 취소돼 누구는 못 받음 (2026-12-05)
    if (HIDE_MENTIONS && c && c.id) setTimeout(() => {
      notionRequest('PATCH', `/v1/comments/${c.id}`, { rich_text: [{ type: 'text', text: { content: head } }] }, key, 0, commentVersion)
        .catch((e) => console.error('투표 알림 댓글 수정 실패:', e.code || e.message));
    }, hideMs);
  }
  const md = (s) => { const [, m, d] = s.split('-').map(Number); const w = '일월화수목금토'[new Date(Date.UTC(+s.slice(0, 4), m - 1, d)).getUTCDay()]; return `${m}/${d}(${w})`; };

  async function create({ title, options, deadline, name, desc, links, notify: notifyNames }) {
    title = clean(title, 80);
    desc = cleanText(desc, 1500); links = cleanLinks(links);
    const opts = [...new Set((Array.isArray(options) ? options : []).map((o) => clean(o, 60)).filter(Boolean))].slice(0, 30);
    if (!title || opts.length < 2 || !authors.includes(name)) throw new AppError('BAD_REQUEST');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(deadline || '')) || deadline < todayKst()) throw new AppError('BAD_REQUEST');
    const page = await notionRequest('POST', '/v1/pages', {
      parent: { type: 'data_source_id', data_source_id: POLLS_DS },
      icon: { type: 'emoji', emoji: '🗳️' },
      properties: {
        '주제': { title: [{ text: { content: title } }] },
        '마감일': { date: { start: deadline } },
        '만든 사람': { rich_text: [{ text: { content: name } }] },
        '설명': { rich_text: rt(desc) },
        '알림 대상': { rich_text: rt(pick(notifyNames).map(([n]) => n).join(', ')) },
        '링크': { rich_text: rt(linksToText(links)) },
      },
      children: [{ object: 'block', type: 'embed', embed: { url: `${baseUrl}/vote` } }],
    }, writeKey);
    const pid = normId(page.id);
    // 페이지 안 embed 주소를 이 투표 전용으로 고침 (만들 때는 아직 ID를 몰라서)
    try {
      const kids = await notionRequest('GET', `/v1/blocks/${pid}/children?page_size=10`, null, writeKey);
      const emb = (kids.results || []).find((b) => b.type === 'embed');
      if (emb) await notionRequest('PATCH', `/v1/blocks/${emb.id}`, { embed: { url: `${baseUrl}/vote?poll=${pid}` } }, writeKey);
    } catch (e) { console.error('투표 페이지 embed 주소 수정 실패:', e.code || e.message); }
    for (const o of opts) {
      await notionRequest('POST', '/v1/pages', {
        parent: { type: 'data_source_id', data_source_id: OPTIONS_DS },
        properties: { '선택지': { title: [{ text: { content: o } }] }, '투표': { relation: [{ id: pid }] } },
      }, writeKey);
    }
    invalidate();
    // 만든 사람이 고른 사람에게만 알림 (2026-12-05 명기님 요청)
    const chosen = pick(notifyNames);
    let notified = 0;
    if (chosen.length) {
      try { await notify(pid, `🗳️ 새 투표: ${title} · 마감 ${md(deadline)} · 만든 사람 ${name} · 참여 바랍니다`, name, NOTIFY_ALL ? chosen : null); notified = NOTIFY_ALL ? chosen.length : 1; }
      catch (e) { notified = -1; console.error('새 투표 알림 실패:', e.code || e.message); }
    }
    return { id: pid, notified };
  }

  // ── 📣 투표 부탁: 아직 안 한 사람에게만 알림 (투표마다 10분에 한 번) ──
  const lastRemind = new Map();
  async function remind(pollId, name, toNames) {
    if (!ID_RE.test(pollId)) throw new AppError('BAD_REQUEST');
    invalidate();
    const d = await load();
    const p = d.polls.find((x) => x.id === pollId);
    if (!p) throw new AppError('BAD_REQUEST');
    if (p.closed) throw new AppError('VOTE_CLOSED');
    if (Date.now() - (lastRemind.get(pollId) || 0) < 3 * 60 * 1000) throw new AppError('VOTE_REMIND_WAIT');
    const targets = pick(toNames);   // 부탁할 때 고른 사람에게만
    if (!targets.length) throw new AppError('VOTE_NO_TARGET');
    const left = targets.map(([n]) => n);
    lastRemind.set(pollId, Date.now());
    const head = `📣 투표 부탁드립니다: ${p.title}${p.deadline ? ` · 마감 ${md(p.deadline)}` : ''} · ${name}님 요청 · 아직 안 하신 분 참여 바랍니다`;
    try { await notify(p.id, head, name, NOTIFY_ALL ? targets : null); }
    catch (e) { lastRemind.delete(pollId); throw e; }
    return { sent: NOTIFY_ALL ? targets.length : 1, left: left.length };
  }

  // ── 마감된 투표 결과 알림 (5분마다 확인) ──
  let checking = false;
  async function checkClosed() {
    if (checking) return; checking = true;
    try {
      invalidate();
      const d = await load();
      for (const p of d.polls.filter((x) => x.closed && !x.notified)) {
        const ranked = [...p.options].sort((a, b) => b.voterIds.length - a.voterIds.length);
        const top = ranked[0] ? ranked[0].voterIds.length : 0;
        const total = p.options.reduce((s, o) => s + o.voterIds.length, 0);
        const winners = top ? ranked.filter((o) => o.voterIds.length === top).map((o) => o.title) : [];
        const lines = ranked.slice(0, 5).map((o) => `${o.title} ${o.voterIds.length}표`).join(' · ');
        const head = total
          ? `🗳️ 투표 마감: ${p.title} → 🏆 ${winners.join(', ')} (${top}표) · 결과 ${lines} · 총 ${total}명 참여`
          : `🗳️ 투표 마감: ${p.title} · 참여한 사람이 없습니다`;
        try {
          const to = p.notifyTo.length ? pick(p.notifyTo) : notifyStaff;   // 처음 고른 사람에게 (예전 투표는 모두)
          if (to.length) await notify(p.id, head, p.creator, NOTIFY_ALL ? to : null);
          await notionRequest('PATCH', `/v1/pages/${p.id}`, { properties: { '결과 알림': { checkbox: true } } }, writeKey);
          console.log(`투표 결과 알림: ${p.title}`);
        } catch (e) { console.error('투표 결과 알림 실패:', p.title, e.code || e.message); }
      }
      invalidate();
    } catch (e) { console.error('투표 마감 확인 실패:', e.code || e.message); }
    finally { checking = false; }
  }
  const start = (ms) => { setTimeout(checkClosed, 30 * 1000).unref(); setInterval(checkClosed, ms).unref(); };

  return { list, cast, addOption, create, editInfo, remind, deletePoll, start, checkClosed, normId, authors };
};

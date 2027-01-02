// 열린기획 직원앱 (/app) — 앱 화면이 보내는 노션 요청을 서버가 직원앱 전용 키(APP_NOTION_KEY)로 대신 처리합니다.
// 앱이 쓰던 노션 도구 5가지(조회·만들기·고치기·페이지 읽기·지우기)를 같은 모양으로 흉내 냅니다.
// 정해 둔 표(일정·공지·긴급안건·차량·정비·장비 이슈)와 장비 페이지 말고는 손대지 못하게 막습니다.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function staffApp({ notionRequest, AppError, readJson, sendJson, sendError, limited, ERRORS = {}, onPhotoChange = () => {} }) {
  const KEY = process.env.APP_NOTION_KEY || '';
  const PASSWORD = process.env.APP_PASSWORD || '';          // 비워 두면 비밀번호 없이 열림
  const nid = (s) => { const t = String(s || '').replace(/-/g, ''); return (t.match(/[0-9a-f]{32}/i) || [t])[0].toLowerCase(); };
  const dash = (s) => { const h = nid(s); return h.length === 32 ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : h; };

  // 앱이 읽고 쓸 수 있는 표(데이터 소스)
  const SOURCES = new Set([
    '272d2f7f-5131-8205-b193-87613435dcf2', // 근무(일정)
    '41bd2f7f-5131-8169-86ef-000bdd8a6bb2', // 공지 목록
    '418d2f7f-5131-80fc-a2de-000b89047a6f', // 긴급안건
    'f5cd2f7f-5131-82fe-8382-070dcf19a274', // 차량 관리 대장
    '23fd2f7f-5131-83c3-82de-071f6c65e6c7', '19cd2f7f-5131-82b8-894a-07855a9e3e89', // 정비 내역
    '871d2f7f-5131-8205-97b5-874e9714911b', '4ccd2f7f-5131-822e-8f52-87b5b1245f7d',
    '31d32b4f-9f75-4664-a937-bfd99f6a30ad', '6fdb220d-3b0d-458a-bb2c-855175593582', // 장비 이슈 기록 8곳
    '76062362-f238-4f57-8eb1-24b808f5404b', '277acdd6-e862-4aa7-ae55-41d92d523c82',
    '3abb973b-ea57-4078-b150-f56e8efb9956', '7849a27b-75e2-44ab-8770-cd67792dacac',
    '73548731-40be-4fc9-89ea-10297cc37a6b', 'e3a82f75-0922-4b45-8c2b-20df39d2f387',
    '1e0d0f4f-4a33-4a59-9a31-144766e25980', 'ec4896e7-3c00-433f-8f37-84b78ff3973b', // 영상장비 이슈 기록 5곳
    '44c61b30-32af-4b01-9d8d-dde11145c0f6', 'afcddb55-3334-4c4e-a7c0-fcad95fbe89c', 'f45104b2-1082-47de-9d76-16cedfa75cc9',
    '424d2f7f-5131-8191-b822-000bf86fdc30', '424d2f7f-5131-81a8-b089-000b5418da90', // 음향·영상 정비 일정
    '449d2f7f-5131-818d-9020-000be1b77917', // 💡 음향 아이디어 (정비일정현황 › 정비계획표 › 아이디어 메모판)
  ].map(nid));
  const NOTICE_DS = nid('41bd2f7f-5131-8169-86ef-000bdd8a6bb2');
  // 읽기만 하는 장비 분야 페이지(연도별 수량표)
  const READ_PAGES = new Set(['413d2f7f513181e88823ff43b026da51', '413d2f7f51318126a14df14b4aa6d05c', '413d2f7f513181f5bbc4c6563a5ed24d',
    '413d2f7f513181e9b474cf47fb2a1b1b', '413d2f7f513181468ec5c067e3fe6907', '413d2f7f5131819bb505dd3ff7e8032e',
    '413d2f7f5131814f82cae68d7964404f', '413d2f7f5131818ca2b4cf825882f7ae',
    // 영상장비 분야 페이지
    '414d2f7f5131816fb522ef768accfa8e', '414d2f7f513181428a94ebfa4eada6b7', '414d2f7f513181b98650e3b754a22d38',
    '414d2f7f513181719823dd43522bc47a', '414d2f7f51318110953cd857f73b778c']);

  const api = (method, p, body) => notionRequest(method, p, body, KEY);
  const deny = () => { throw new AppError('APP_FORBIDDEN'); };

  // ── 표 구조(칸 종류) — 10분 보관 ──
  const schemas = new Map();
  async function schema(ds) {
    const c = schemas.get(ds);
    if (c && Date.now() - c.at < 10 * 60 * 1000) return c.props;
    const d = await api('GET', `/v1/data_sources/${dash(ds)}`);
    schemas.set(ds, { at: Date.now(), props: d.properties || {} });
    return d.properties || {};
  }
  // 페이지가 어느 표에 속하는지 확인
  async function pageInfo(id) {
    const p = await api('GET', `/v1/pages/${dash(id)}`);
    const par = p.parent || {};
    return { page: p, ds: nid(par.data_source_id || ''), ok: SOURCES.has(nid(par.data_source_id || '')) };
  }

  // ── 노션 값 → 앱 모양(평평한 값) ──
  const plain = (rt) => (rt || []).map((t) => t.plain_text || '').join('');
  const pageUrl = (id) => `https://www.notion.so/${nid(id)}`;
  function flat(page) {
    const o = { url: pageUrl(page.id) };
    for (const [name, v] of Object.entries(page.properties || {})) {
      switch (v.type) {
        case 'title': o[name] = plain(v.title); break;
        case 'rich_text': o[name] = plain(v.rich_text); break;
        case 'select': o[name] = v.select ? v.select.name : null; break;
        case 'status': o[name] = v.status ? v.status.name : null; break;
        case 'multi_select': o[name] = JSON.stringify((v.multi_select || []).map((x) => x.name)); break;
        case 'number': o[name] = v.number; break;
        case 'checkbox': o[name] = v.checkbox ? '__YES__' : '__NO__'; break;
        case 'url': o[name] = v.url; break;
        case 'email': o[name] = v.email; break;
        case 'phone_number': o[name] = v.phone_number; break;
        case 'created_time': o[name] = v.created_time; break;
        case 'last_edited_time': o[name] = v.last_edited_time; break;
        case 'created_by': o[name] = v.created_by && (v.created_by.name || v.created_by.id); break;
        case 'people': o[name] = JSON.stringify((v.people || []).map((x) => x.name || x.id)); break;
        case 'relation': o[name] = JSON.stringify((v.relation || []).map((x) => pageUrl(x.id))); break;
        case 'date':
          o[`date:${name}:start`] = v.date ? v.date.start : null;
          o[`date:${name}:end`] = v.date ? v.date.end : null;
          o[`date:${name}:is_datetime`] = v.date && v.date.start && v.date.start.length > 10 ? 1 : 0;
          break;
        case 'formula': { const f = v.formula || {}; o[name] = f[f.type] && f.type === 'date' ? f.date.start : f[f.type]; break; }
        case 'unique_id': o[name] = v.unique_id ? `${v.unique_id.prefix ? v.unique_id.prefix + '-' : ''}${v.unique_id.number}` : null; break;
        default: break;   // 파일·버튼·롤업 등은 앱에서 안 씀
      }
    }
    return o;
  }

  // ── 앱 모양 → 노션 값 ──
  const rt = (s) => { const out = []; s = String(s == null ? '' : s); for (let i = 0; i < s.length; i += 1900) out.push({ type: 'text', text: { content: s.slice(i, i + 1900) } }); return out; };
  const list = (v) => { if (Array.isArray(v)) return v; if (typeof v === 'string' && v.trim().startsWith('[')) { try { return JSON.parse(v); } catch { /* 아래로 */ } } return v ? [v] : []; };
  function toProps(input, props, isNew) {
    const out = {};
    const dates = {};
    for (const [k, v] of Object.entries(input || {})) {
      const m = k.match(/^date:(.+):(start|end|is_datetime)$/);
      if (m) { (dates[m[1]] = dates[m[1]] || {})[m[2]] = v; continue; }
      const def = props[k];
      if (!def) throw new AppError('BAD_REQUEST');
      const t = def.type;
      if (t === 'title') out[k] = { title: rt(v) };
      else if (t === 'rich_text') out[k] = { rich_text: v == null ? [] : rt(v) };
      else if (t === 'select') out[k] = { select: v ? { name: String(v) } : null };
      else if (t === 'status') { if (v) out[k] = { status: { name: String(v) } }; }
      else if (t === 'multi_select') out[k] = { multi_select: list(v).map((n) => ({ name: String(n) })) };
      else if (t === 'number') out[k] = { number: v == null || v === '' ? null : Number(v) };
      else if (t === 'checkbox') out[k] = { checkbox: v === true || v === '__YES__' };
      else if (t === 'url') out[k] = { url: v || null };
      else if (t === 'relation') out[k] = { relation: list(v).map((u) => ({ id: dash(u) })) };
      else if (t === 'people') out[k] = { people: list(v).map((u) => ({ object: 'user', id: dash(u) })) };   // 정비인원 등 사람 칸 (노션 사용자 id)
      else throw new AppError('BAD_REQUEST');   // 만든 사람·만든 날짜 같은 칸은 고칠 수 없음
    }
    for (const [k, d] of Object.entries(dates)) {
      if (!props[k] || props[k].type !== 'date') throw new AppError('BAD_REQUEST');
      if (d.start === null || d.start === '') { out[k] = { date: null }; continue; }
      if (d.start === undefined) { if (!isNew) continue; out[k] = { date: null }; continue; }
      out[k] = { date: { start: d.start, end: d.end || null } };
    }
    return out;
  }

  // ── 조회 조건 바꾸기 ──
  const DATE_OP = { date_is: 'equals', date_is_before: 'before', date_is_after: 'after', date_is_on_or_before: 'on_or_before', date_is_on_or_after: 'on_or_after' };
  const STR_OP = { string_is: 'equals', string_is_not: 'does_not_equal', string_contains: 'contains', string_does_not_contain: 'does_not_contain', string_starts_with: 'starts_with', string_ends_with: 'ends_with' };
  const NUM_OP = { number_equals: 'equals', number_does_not_equal: 'does_not_equal', number_greater_than: 'greater_than', number_less_than: 'less_than', number_greater_than_or_equal_to: 'greater_than_or_equal_to', number_less_than_or_equal_to: 'less_than_or_equal_to' };
  function convFilter(f, post, props) {
    if (!f) return null;
    if (f.type === 'group') {
      const items = (f.filters || []).map((x) => convFilter(x, f.operator === 'and' ? post : null, props)).filter(Boolean);
      if (!items.length) return null;
      return { [f.operator === 'or' ? 'or' : 'and']: items };
    }
    const p = f.property, op = f.operator, val = f.value && f.value.value;
    const def = props[p]; if (!def) throw new AppError('BAD_REQUEST');
    const t = def.type;
    if (op === 'is_empty' || op === 'is_not_empty') return { property: p, [t]: { [op]: true } };
    if (DATE_OP[op]) {
      if (f.use_end) { if (!post) throw new AppError('BAD_REQUEST'); post.push({ p, op: DATE_OP[op], v: val }); return null; }
      return { property: p, [t]: { [DATE_OP[op]]: val } };
    }
    if (STR_OP[op]) return { property: p, [t]: { [STR_OP[op]]: val } };
    if (NUM_OP[op]) return { property: p, number: { [NUM_OP[op]]: val } };
    if (op === 'enum_is' || op === 'enum_is_not') return { property: p, [t]: { [op === 'enum_is' ? 'equals' : 'does_not_equal']: val } };
    if (op === 'enum_contains' || op === 'enum_does_not_contain') return { property: p, multi_select: { [op === 'enum_contains' ? 'contains' : 'does_not_contain']: val } };
    if (op === 'relation_contains' || op === 'relation_does_not_contain') return { property: p, relation: { [op === 'relation_contains' ? 'contains' : 'does_not_contain']: dash(val) } };
    if (op === 'checkbox_is' || op === 'checkbox_is_not') return { property: p, checkbox: { [op === 'checkbox_is' ? 'equals' : 'does_not_equal']: !!val } };
    throw new AppError('BAD_REQUEST');
  }
  const passPost = (row, post) => post.every(({ p, op, v }) => {
    const d = row[`date:${p}:end`] || row[`date:${p}:start`]; if (!d) return false;
    const a = String(d).slice(0, 10);
    return op === 'equals' ? a === v : op === 'before' ? a < v : op === 'after' ? a > v : op === 'on_or_before' ? a <= v : a >= v;
  });

  async function query(data) {
    if (!data || data.mode !== 'rows') throw new AppError('BAD_REQUEST');
    const ds = nid(data.data_source_url); if (!SOURCES.has(ds)) deny();
    const props = await schema(ds);
    const post = [];
    const filter = convFilter(data.filter, post, props);
    const limit = Math.min(Number(data.limit) || 50, 100);
    const body = { page_size: 100 };
    if (filter) body.filter = filter.property ? filter : filter;
    if (Array.isArray(data.sort) && data.sort.length) body.sorts = data.sort.map((s) => ({ property: s.property, direction: s.direction === 'descending' ? 'descending' : 'ascending' }));
    const out = [];
    let cursor, pages = 0;
    do {
      if (cursor) body.start_cursor = cursor;
      const r = await api('POST', `/v1/data_sources/${dash(ds)}/query`, body);
      for (const pg of r.results || []) { const row = flat(pg); if (!post.length || passPost(row, post)) out.push(row); }
      cursor = r.has_more ? r.next_cursor : null; pages++;
    } while (cursor && out.length < limit && pages < (post.length ? 8 : 1));
    return { results: out.slice(0, limit), has_more: !!cursor || out.length > limit };
  }

  // ── 페이지 본문 → 앱이 읽던 글 모양 ──
  const inline = (rts) => (rts || []).map((t) => { const s = (t.plain_text || '').replace(/</g, '‹').replace(/>/g, '›'); return t.annotations && t.annotations.bold && s.trim() ? `<b>${s}</b>` : s; }).join('');
  async function children(id) {
    const all = []; let cursor;
    do { const r = await api('GET', `/v1/blocks/${dash(id)}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`); all.push(...(r.results || [])); cursor = r.has_more ? r.next_cursor : null; } while (cursor && all.length < 1000);
    return all;
  }
  async function toMd(blocks, deep) {
    const out = [];
    for (const b of blocks) {
      const v = b[b.type] || {};
      const txt = inline(v.rich_text);
      switch (b.type) {
        case 'paragraph':
          if (v.color === 'gray_background') out.push(`<p color="gray_bg">\n<p>${txt || '　'}</p>\n</p>`);
          else out.push(txt);
          break;
        case 'heading_1': out.push(`# ${txt}`); break;
        case 'heading_2': out.push(`## ${txt}`); break;
        case 'heading_3': out.push(`### ${txt}`); break;
        case 'bulleted_list_item': out.push(`- ${txt}`); break;
        case 'numbered_list_item': out.push(`1. ${txt}`); break;
        case 'to_do': out.push(`- [${v.checked ? 'x' : ' '}] ${txt}`); break;
        case 'quote': out.push(`> ${txt}`); break;
        case 'callout': out.push(`<callout>\n${txt}\n</callout>`); break;
        case 'toggle': out.push(deep && b.has_children ? `<toggle>${txt}\n\n${await toMd(await children(b.id), false)}\n</toggle>` : `<toggle>${txt}</toggle>`); break;
        case 'divider': out.push('---'); break;
        case 'child_page': out.push(`<page url="${pageUrl(b.id)}">${(v.title || '').replace(/[<>]/g, '')}</page>`); break;
        case 'child_database': out.push(`<database>${(v.title || '').replace(/[<>]/g, '')}</database>`); break;
        case 'image': out.push('<image>'); break;
        case 'table': {
          const rows = await children(b.id);
          out.push('<table>\n' + rows.filter((r) => r.type === 'table_row').map((r) => '<tr>\n' + (r.table_row.cells || []).map((c) => `<td>\n${inline(c)}\n</td>`).join('\n') + '\n</tr>').join('\n') + '\n</table>');
          break;
        }
        default: break;
      }
    }
    return out.join('\n\n');
  }
  async function fetchPage(id) {
    id = nid(id);
    if (!READ_PAGES.has(id)) { const info = await pageInfo(id); if (!info.ok) deny(); }
    const md = await toMd(await children(id), READ_PAGES.has(id)); // 장비 분야 페이지는 토글 안(리시버별 주파수 등)까지 읽음
    return { text: `<content>\n${md}\n</content>` };
  }

  // ── 앱이 쓰는 글 → 노션 블록 ──
  function richFromMd(s) {
    const parts = []; const re = /\*\*([^*]+)\*\*/g; let last = 0, m;
    while ((m = re.exec(s))) { if (m.index > last) parts.push(...rt(s.slice(last, m.index))); parts.push(...rt(m[1]).map((x) => ({ ...x, annotations: { bold: true } }))); last = re.lastIndex; }
    if (last < s.length) parts.push(...rt(s.slice(last)));
    return parts;
  }
  function toBlocks(md) {
    const blocks = [];
    for (const chunk of String(md || '').split(/\n{2,}/)) {
      const c = chunk.trim(); if (!c) continue;
      if (/^<p color="gray_bg">/.test(c)) { blocks.push({ type: 'paragraph', paragraph: { rich_text: rt('　'), color: 'gray_background' } }); continue; }
      const lines = c.split('\n');
      if (lines.every((l) => /^(-|\d+\.)\s/.test(l.trim()))) {
        for (const l of lines) { const num = /^\d+\./.test(l.trim()); const t = l.trim().replace(/^(-|\d+\.)\s/, ''); const ty = num ? 'numbered_list_item' : 'bulleted_list_item'; blocks.push({ type: ty, [ty]: { rich_text: richFromMd(t) } }); }
        continue;
      }
      const h = c.match(/^(#{1,3})\s+(.*)$/);
      if (h && lines.length === 1) { const ty = `heading_${h[1].length}`; blocks.push({ type: ty, [ty]: { rich_text: richFromMd(h[2]) } }); continue; }
      blocks.push({ type: 'paragraph', paragraph: { rich_text: richFromMd(c) } });
    }
    return blocks;
  }
  async function append(id, blocks) { for (let i = 0; i < blocks.length; i += 90) await api('PATCH', `/v1/blocks/${dash(id)}/children`, { children: blocks.slice(i, i + 90) }); }

  async function updatePage(input) {
    const info = await pageInfo(input.page_id); if (!info.ok) deny();
    if (input.command === 'update_properties') {
      const props = await schema(info.ds);
      await api('PATCH', `/v1/pages/${dash(input.page_id)}`, { properties: toProps(input.properties, props, false) });
      return { ok: true };
    }
    if (input.command === 'insert_content') { await append(input.page_id, toBlocks(input.content)); return { ok: true }; }
    if (input.command === 'replace_content') {
      if (info.ds !== NOTICE_DS) deny();   // 본문 통째 바꾸기는 공지에서만
      const old = await children(input.page_id);
      for (const b of old) if (!['child_page', 'child_database'].includes(b.type)) await api('DELETE', `/v1/blocks/${b.id}`);
      await append(input.page_id, toBlocks(input.new_str));
      return { ok: true };
    }
    throw new AppError('BAD_REQUEST');
  }
  async function createPages(input) {
    const par = input.parent || {}; const ds = nid(par.data_source_id); if (!SOURCES.has(ds)) deny();
    const props = await schema(ds);
    const made = [];
    for (const pg of (input.pages || []).slice(0, 5)) {
      const body = { parent: { type: 'data_source_id', data_source_id: dash(ds) }, properties: toProps(pg.properties, props, true) };
      const blocks = pg.content ? toBlocks(pg.content) : [];
      if (blocks.length) body.children = blocks.slice(0, 90);
      const r = await api('POST', '/v1/pages', body);
      if (blocks.length > 90) await append(r.id, blocks.slice(90));
      made.push({ url: pageUrl(r.id) });
    }
    return { pages: made };
  }
  async function deletePages(input) {
    for (const id of (input.page_ids || []).slice(0, 5)) {
      const info = await pageInfo(id); if (!info.ok) deny();
      await api('PATCH', `/v1/pages/${dash(id)}`, { in_trash: true });
    }
    return { ok: true };
  }

  // ── 일정의 자료·사진 하위 페이지 ──
  const WORK_DS = nid('272d2f7f-5131-8205-b193-87613435dcf2');
  const KIND = { doc: { re: /사전미팅|자료/, title: '사전미팅및자료파일 첨부' }, photo: { re: /현장사진|사진/, title: '사진보관함' } };
  async function subPage(eventId, kind, make) {
    const info = await pageInfo(eventId); if (info.ds !== WORK_DS) deny();
    // 장기행사의 날별 근무 줄이면 상위 행사로 (자료·사진은 행사 한 곳에 모음)
    const rel = info.page.properties && info.page.properties['상위 행사'];
    const parent = rel && rel.type === 'relation' && rel.relation && rel.relation[0] && rel.relation[0].id;
    if (parent) eventId = nid(parent);
    const kids = await children(eventId);
    const hit = kids.find((b) => b.type === 'child_page' && KIND[kind].re.test(b.child_page.title || ''));
    if (hit) return nid(hit.id);
    if (!make) return null;
    const r = await api('POST', '/v1/pages', { parent: { type: 'page_id', page_id: dash(eventId) }, properties: { title: { title: rt(KIND[kind].title) } } });
    return nid(r.id);
  }
  // 하위 페이지 안의 파일·사진 목록
  async function listFiles(eventId, kind) {
    const sub = await subPage(eventId, kind, false);
    if (!sub) return { page: null, items: [] };
    const items = [];
    for (const b of await children(sub)) {
      const v = b[b.type] || {};
      if (['image', 'file', 'pdf', 'video', 'audio'].includes(b.type)) {
        const url = v.type === 'file' ? v.file && v.file.url : v.type === 'external' ? v.external && v.external.url : null;
        let name = v.name || plain(v.caption) || '';
        if (!name && url) { try { name = decodeURIComponent(new URL(url).pathname.split('/').pop()); } catch { name = ''; } }
        items.push({ t: b.type, url, name: name || (b.type === 'image' ? '사진' : '파일') });
      } else if (b.type === 'paragraph' && (v.rich_text || []).some((x) => x.annotations && x.annotations.bold)) {
        items.push({ t: 'head', name: plain(v.rich_text) });
      }
    }
    return { page: pageUrl(sub), items };
  }
  // 노션이 받는 확장자 (그 밖의 파일은 zip으로 묶어 올림)
  const OK_EXT = new Set('pdf txt csv json md html xml doc docx xls xlsx ppt pptx odt ods odp rtf zip gz tar 7z rar epub ics jpg jpeg png gif webp heic heif svg tif tiff bmp avif mp3 wav m4a aac ogg flac mp4 mov webm m4v avi mkv dwg dxf'.split(' '));
  const crcTable = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
  const crc32 = (buf) => { let c = -1; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  function zipOne(name, data) {      // 압축 없이 담기만 하는 zip (한글 이름 지원)
    const nm = Buffer.from(name, 'utf8'), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + nm.length, 12); end.writeUInt32LE(30 + nm.length + data.length, 16);
    return Buffer.concat([lh, nm, data, ch, nm, end]);
  }
  const MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', zip: 'application/zip' };
  async function sendFile(name, data, type) {
    const up = await api('POST', '/v1/file_uploads', { mode: 'single_part', filename: name, content_type: type });
    const form = new FormData();
    form.append('file', new Blob([data], { type }), name);
    let res;
    try {
      res = await fetch(`${process.env.NOTION_API_BASE || 'https://api.notion.com'}/v1/file_uploads/${up.id}/send`, { method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Notion-Version': '2025-09-03' }, body: form, signal: AbortSignal.timeout(60000) });
    } catch { throw new AppError('NOTION_NETWORK'); }
    if (!res.ok) { console.error('파일 올리기 실패', res.status, await res.text().catch(() => '')); throw new AppError('APP_UPLOAD_FAIL'); }
    return up.id;
  }
  const kstStamp = () => { const d = new Date(Date.now() + 9 * 3600e3); return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
  async function upload(q, data) {
    const kind = q.get('kind') === 'photo' ? 'photo' : 'doc';
    let name = String(q.get('name') || 'file').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 120);
    let ext = (name.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
    let type = String(q.get('type') || '') || MIME[ext] || 'application/octet-stream';
    if (!OK_EXT.has(ext)) { data = zipOne(name, data); name = `${name}.zip`; ext = 'zip'; type = 'application/zip'; }
    const sub = await subPage(q.get('event'), kind, true);
    const id = await sendFile(name, data, type);
    const blocks = [];
    const by = String(q.get('by') || '').slice(0, 20);
    if (q.get('head') === '1' && by) blocks.push({ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: `${by} · ${kstStamp()}` }, annotations: { bold: true } }] } });
    const bt = type.startsWith('image/') ? 'image' : ext === 'pdf' ? 'pdf' : 'file';
    blocks.push({ type: bt, [bt]: { type: 'file_upload', file_upload: { id }, ...(bt === 'file' ? { name } : {}) } });
    await append(sub, blocks);
    memo.clear();
    return { ok: true, name, zipped: ext === 'zip' && !/\.zip$/i.test(String(q.get('name') || '')) };
  }

  // ── 📸 사진보관함 (/app/photos?event=) ──
  // 사진은 일정의 「📸 사진보관함」 하위 페이지(예전 이름 「행사현장사진」)에 저장합니다. 보관함은 올리기·보기·한꺼번에 받기를 맡습니다.
  // 테스트 표(테스트페이지 아래 근무 DB 복사본)는 구조물 체크 키(NOTION_WRITE_KEY)로 읽고 씁니다.
  const TEST_DS = nid(process.env.TEST_DATA_SOURCE_ID || '41bd2f7f-5131-81fc-b5c9-000bfe200727');
  const WRITE_KEY = process.env.NOTION_WRITE_KEY || '';
  const papi = (k, method, p2, body) => notionRequest(method, p2, body, k);
  async function photoEvent(eventId) {        // → { key, eventId(상위 행사 기준), page }
    let key = KEY, page;
    try { page = await papi(KEY, 'GET', `/v1/pages/${dash(eventId)}`); } catch (e) { if (!WRITE_KEY) throw e; key = WRITE_KEY; page = await papi(key, 'GET', `/v1/pages/${dash(eventId)}`); }
    let ds = nid((page.parent || {}).data_source_id || '');
    if (ds === TEST_DS && key !== WRITE_KEY && WRITE_KEY) key = WRITE_KEY;
    if (ds !== WORK_DS && ds !== TEST_DS) deny();
    const rel = page.properties && page.properties['상위 행사'];
    const parent = rel && rel.type === 'relation' && rel.relation && rel.relation[0] && rel.relation[0].id;
    if (parent) { eventId = nid(parent); page = await papi(key, 'GET', `/v1/pages/${dash(eventId)}`); }
    return { key, eventId: nid(eventId), page };
  }
  async function pchildren(key, id) {
    const all = []; let cursor;
    do { const r = await papi(key, 'GET', `/v1/blocks/${dash(id)}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`); all.push(...(r.results || [])); cursor = r.has_more ? r.next_cursor : null; } while (cursor && all.length < 2000);
    return all;
  }
  async function photoSub(ev, make) {
    const hit = (await pchildren(ev.key, ev.eventId)).find((b) => b.type === 'child_page' && /^(?:📸\s*)?(?:사진보관함|행사\s?현장사진)/.test(b.child_page.title || ''));
    if (hit) return nid(hit.id);
    if (!make) return null;
    const r = await papi(ev.key, 'POST', '/v1/pages', { parent: { type: 'page_id', page_id: dash(ev.eventId) }, icon: { type: 'emoji', emoji: '📸' }, properties: { title: { title: rt('사진보관함') } } });
    return nid(r.id);
  }
  const userNames = new Map();
  async function userName(key, id) {
    if (!id) return '';
    if (userNames.has(id)) return userNames.get(id);
    let n = '';
    try { const u = await papi(key, 'GET', `/v1/users/${id}`); n = u.type === 'bot' ? '' : (u.name || ''); } catch { n = ''; }
    n = ({ '인기 조': '조인기', Mook_sound_89: '윤상묵' })[n] || n;
    userNames.set(id, n); return n;
  }
  const kst = (iso) => { const d = new Date(new Date(iso).getTime() + 9 * 3600e3); return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
  async function photoList(eventId) {
    const ev = await photoEvent(eventId);
    const props = ev.page.properties || {};
    const tp = Object.values(props).find((v) => v.type === 'title');
    const dt = props['날짜'] && props['날짜'].date;
    const out = { event: { id: ev.eventId, title: tp ? plain(tp.title) : '', start: dt ? dt.start : null, end: dt ? dt.end : null, url: pageUrl(ev.eventId) }, page: null, items: [], failed: [] };
    const sub = await photoSub(ev, false);
    if (!sub) return out;
    out.page = pageUrl(sub);
    const fail = new Map();
    // 안내 상자(콜아웃)·토글·단 안에 들어간 사진도 찾기 (3단계까지)
    const NEST = new Set(['callout', 'toggle', 'column_list', 'column', 'quote', 'synced_block', 'bulleted_list_item', 'numbered_list_item', 'paragraph']);
    const flat = async (id, depth) => { const out = []; for (const b of await pchildren(ev.key, id)) { out.push(b); if (b.has_children && depth < 3 && NEST.has(b.type)) out.push(...await flat(b.id, depth + 1)); } return out; };
    for (const b of await flat(sub, 0)) {
      const v = b[b.type] || {};
      if (b.type === 'image' || b.type === 'video') {
        const url = v.type === 'file' ? v.file && v.file.url : v.type === 'external' ? v.external && v.external.url : null;
        if (!url) continue;
        let name = v.name || '';
        if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split('/').pop()); } catch { name = ''; } }
        let by = plain(v.caption), at = '';
        const m = by.match(/^(.+?) · (\d+\/\d+ \d+:\d+)$/);
        if (m) { by = m[1]; at = m[2]; } else { by = await userName(ev.key, b.created_by && b.created_by.id); at = kst(b.created_time); }
        out.items.push({ id: nid(b.id), t: b.type, url, name: name || '사진', by, at });
      } else if (b.type === 'embed' && !(v.url)) {          // 폰 노션 앱에서 올리다 멈춘 빈 칸
        const who = (b.created_by && b.created_by.id) || '';
        const k = `${who}|${String(b.created_time).slice(0, 16)}`;
        if (!fail.has(k)) fail.set(k, { who, at: kst(b.created_time), n: 0 });
        fail.get(k).n++;
      }
    }
    for (const f of fail.values()) out.failed.push({ by: (await userName(ev.key, f.who)) || '누군가', at: f.at, n: f.n });
    return out;
  }
  const PHOTO_MAX = 50 * 1024 * 1024;
  async function sendBig(key, name, data, type) {   // 20MB가 넘으면 여러 조각으로 나눠 올림
    const base = process.env.NOTION_API_BASE || 'https://api.notion.com';
    const PART = 10 * 1024 * 1024, multi = data.length > 20 * 1024 * 1024, parts = multi ? Math.ceil(data.length / PART) : 1;
    const up = await papi(key, 'POST', '/v1/file_uploads', multi ? { mode: 'multi_part', number_of_parts: parts, filename: name, content_type: type } : { mode: 'single_part', filename: name, content_type: type });
    for (let i = 0; i < parts; i++) {
      const form = new FormData();
      form.append('file', new Blob([multi ? data.subarray(i * PART, (i + 1) * PART) : data], { type }), name);
      if (multi) form.append('part_number', String(i + 1));
      let res;
      try { res = await fetch(`${base}/v1/file_uploads/${up.id}/send`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Notion-Version': '2025-09-03' }, body: form, signal: AbortSignal.timeout(120000) }); } catch { throw new AppError('NOTION_NETWORK'); }
      if (!res.ok) { console.error('사진 올리기 실패', res.status, await res.text().catch(() => '')); throw new AppError('APP_UPLOAD_FAIL'); }
    }
    if (multi) await papi(key, 'POST', `/v1/file_uploads/${up.id}/complete`, {});
    return up.id;
  }
  async function photoUpload(q, data) {
    let name = String(q.get('name') || 'photo.jpg').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 120);
    const ext = (name.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
    let type = String(q.get('type') || '') || MIME[ext] || '';
    if (!/^(image|video)\//.test(type)) type = ({ mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', webm: 'video/webm' })[ext] || MIME[ext] || '';
    if (!/^(image|video)\//.test(type) || !OK_EXT.has(ext)) throw new AppError('BAD_REQUEST');
    const ev = await photoEvent(q.get('event'));
    const sub = await photoSub(ev, true);
    const id = await sendBig(ev.key, name, data, type);
    const by = String(q.get('by') || '').slice(0, 20);
    const bt = type.startsWith('video/') ? 'video' : 'image';
    const cap = by ? [{ type: 'text', text: { content: `${by} · ${kstStamp()}` } }] : [];
    await papi(ev.key, 'PATCH', `/v1/blocks/${dash(sub)}/children`, { children: [{ type: bt, [bt]: { type: 'file_upload', file_upload: { id }, caption: cap } }] });
    memo.clear();
    return { ok: true, name };
  }
  // 블록이 사진 페이지 안(바로 아래 또는 상자·토글 안 3단계까지)에 있는지
  async function underSub(key, b, sub) {
    let par = b.parent || {};
    for (let i = 0; i < 4; i++) {
      if (par.type === 'page_id') return nid(par.page_id) === sub;
      if (par.type !== 'block_id') return false;
      par = (await papi(key, 'GET', `/v1/blocks/${dash(par.block_id)}`)).parent || {};
    }
    return false;
  }
  // 사진 한 장 받기(사진첩 저장·묶음 받기용) — 그 일정의 사진 페이지 안 사진만
  async function photoBlock(eventId, blockId) {
    const ev = await photoEvent(eventId);
    const sub = await photoSub(ev, false); if (!sub) deny();
    const b = await papi(ev.key, 'GET', `/v1/blocks/${dash(blockId)}`);
    if (!['image', 'video'].includes(b.type) || !(await underSub(ev.key, b, sub))) deny();
    const v = b[b.type] || {};
    const url = v.type === 'file' ? v.file && v.file.url : v.type === 'external' ? v.external && v.external.url : null;
    if (!url) deny();
    let name = v.name || '';
    if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split('/').pop()); } catch { name = 'photo.jpg'; } }
    return { url, name };
  }
  // 사진 지우기 — 누구나, 그 일정 사진 페이지 안 사진·영상만. 노션 휴지통으로(페이지 기록에서 되살릴 수 있음)
  async function photoDelete(eventId, ids) {
    const ev = await photoEvent(eventId);
    const sub = await photoSub(ev, false); if (!sub) deny();
    let n = 0;
    for (const id of ids.slice(0, 100)) {
      const b = await papi(ev.key, 'GET', `/v1/blocks/${dash(id)}`);
      if (!['image', 'video'].includes(b.type) || !(await underSub(ev.key, b, sub))) continue;
      await papi(ev.key, 'DELETE', `/v1/blocks/${dash(id)}`);
      n++;
    }
    memo.clear();
    return { ok: true, deleted: n };
  }
  // 압축 없이 담는 zip을 흘려 보내기 (사진은 이미 압축돼 있음, 데이터 설명자 방식)
  async function streamZip(res, files, title) {
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="photos.zip"; filename*=UTF-8''${encodeURIComponent(title)}.zip`, 'Cache-Control': 'no-store' });
    const cen = []; let off = 0; const used = new Set();
    for (const f of files) {
      let r; try { r = await fetch(f.url, { signal: AbortSignal.timeout(120000) }); } catch { continue; }
      if (!r.ok) continue;
      const data = Buffer.from(await r.arrayBuffer());
      let nm = f.name; for (let i = 2; used.has(nm); i++) nm = f.name.replace(/(\.[^.]*)?$/, (x) => `(${i})${x || ''}`);
      used.add(nm);
      const n = Buffer.from(nm, 'utf8'), crc = crc32(data);
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0808, 6); lh.writeUInt16LE(n.length, 26);
      const dd = Buffer.alloc(16); dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(data.length, 8); dd.writeUInt32LE(data.length, 12);
      res.write(Buffer.concat([lh, n])); res.write(data); res.write(dd);
      const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0808, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
      cen.push(Buffer.concat([ch, n]));
      off += 30 + n.length + data.length + 16;
    }
    const cd = Buffer.concat(cen);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(cen.length, 8); end.writeUInt16LE(cen.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
    res.end(Buffer.concat([cd, end]));
  }

  // ── 일정 페이지 본문 전체(앱 안에서 노션처럼 보여 주기) ──
  // 볼 수 있는 페이지: 근무 DB 일정, 또는 그 아래 하위 페이지(2단계까지)
  async function viewable(id) {
    let cur = nid(id), first = null;
    for (let i = 0; i < 3; i++) {
      const p = await api('GET', `/v1/pages/${dash(cur)}`);
      if (!first) first = p;
      const par = p.parent || {};
      if (par.type === 'data_source_id' && nid(par.data_source_id) === WORK_DS) return { page: first, top: i === 0 };
      if (par.type !== 'page_id') break;
      cur = nid(par.page_id);
    }
    deny();
  }
  const rich = (rts) => (rts || []).map((t) => ({ x: t.plain_text || '', a: t.annotations || {}, h: t.href || null }));
  const fileUrl = (v) => (v && (v.type === 'file' ? v.file && v.file.url : v.type === 'external' ? v.external && v.external.url : v.type === 'file_upload' ? null : null)) || null;
  const DEEP = new Set(['toggle', 'callout', 'quote', 'column_list', 'column', 'bulleted_list_item', 'numbered_list_item', 'to_do', 'synced_block', 'paragraph', 'heading_1', 'heading_2', 'heading_3', 'table']);
  async function blockTree(id, depth) {
    const list = await children(id);
    return Promise.all(list.map(async (b) => {
      const v = b[b.type] || {};
      const o = { t: b.type, id: nid(b.id) };
      if (v.rich_text) o.r = rich(v.rich_text);
      if (v.color && v.color !== 'default') o.c = v.color;
      if (b.type === 'to_do') o.ck = !!v.checked;
      if (b.type === 'callout' && v.icon) o.ic = v.icon.emoji || '';
      if (b.type === 'child_page') { o.title = v.title || ''; o.url = pageUrl(b.id); }
      if (b.type === 'child_database') { o.title = v.title || ''; o.url = pageUrl(b.id); }
      if (b.type === 'link_to_page') { const pid2 = v.page_id || v.database_id; if (pid2) o.url = pageUrl(pid2); }
      if (['image', 'file', 'pdf', 'video', 'audio'].includes(b.type)) {
        o.url = fileUrl(v); o.cap = plain(v.caption); o.name = v.name || '';
        if (!o.name && o.url) { try { o.name = decodeURIComponent(new URL(o.url).pathname.split('/').pop()); } catch { /* 이름 없음 */ } }
      }
      if (['embed', 'bookmark', 'link_preview'].includes(b.type)) { o.url = v.url || ''; o.cap = plain(v.caption); }
      if (b.type === 'code') o.lang = v.language || '';
      if (b.type === 'table') o.hh = !!v.has_column_header;
      if (b.type === 'table_row') o.cells = (v.cells || []).map(rich);
      if (b.has_children && depth < 4 && DEEP.has(b.type)) o.k = await blockTree(b.id, depth + 1);
      return o;
    }));
  }
  async function pageView(id) {
    const { page } = await viewable(id);
    const props = page.properties || {};
    const tp = Object.values(props).find((v) => v.type === 'title');
    // 장기행사 날별 줄이면 상위 행사 정보도 알려 줌
    const rel = props['상위 행사'];
    const parent = rel && rel.type === 'relation' && rel.relation && rel.relation[0] ? pageUrl(rel.relation[0].id) : null;
    return { url: pageUrl(page.id), title: tp ? plain(tp.title) : '', parent, edited: page.last_edited_time, blocks: await blockTree(page.id, 0) };
  }

  // ── 서버 기억(1분): 같은 조회는 노션에 다시 묻지 않음. 누가 저장하면 바로 비움 ──

  // ── 📅 일정 전체 묶음 (열린앱 달력용) ──
  // 근무 DB 일정 전부(2010년~)를 서버가 미리 모아 두고, 앱은 파일 하나로 받습니다.
  // 처음 한 번 전부 모으고 → 3분마다 고쳐진 것만 따라 고치고 → 30분마다 다시 전부(지운 일정 정리).
  const EVENT_DS = nid('272d2f7f-5131-8205-b193-87613435dcf2');
  const SNAP_FIELDS = new Set(['url', '일정명 / Tasks', '근무자', '장소', '이용 차량', '업무속성', '구분', '출근시간', '설명', '상위 행사']);
  const slim = (row) => { const o = {}; for (const [k, v] of Object.entries(row)) if (SNAP_FIELDS.has(k) || k.startsWith('date:날짜:')) o[k] = v; return o; };
  const snap = { rows: null, ver: 0, at: 0, full: 0, busy: null, body: null, gz: null };
  async function snapQuery(filter) {
    const out = []; let cursor, n = 0;
    do {
      const body = { page_size: 100 }; if (filter) body.filter = filter; if (cursor) body.start_cursor = cursor;
      const r = await api('POST', `/v1/data_sources/${dash(EVENT_DS)}/query`, body);
      out.push(...(r.results || [])); cursor = r.has_more ? r.next_cursor : null;
    } while (cursor && ++n < 300);
    return out;
  }
  function snapPack() {
    snap.ver = Date.now();
    snap.body = Buffer.from(JSON.stringify({ ver: snap.ver, rows: [...snap.rows.values()] }));
    snap.gz = require('zlib').gzipSync(snap.body);
  }
  function snapRun(kind) {
    if (!KEY) return Promise.resolve();
    if (snap.busy) return snap.busy;
    const t0 = Date.now();
    snap.busy = (async () => {
      if (kind === 'full' || !snap.rows) {
        const pages = await snapQuery(null);
        const m = new Map(); for (const pg of pages) { const r = slim(flat(pg)); if (r['date:날짜:start']) m.set(r.url, r); }
        snap.rows = m; snap.full = t0; snap.at = t0; snapPack();
        console.log(`📅 일정 묶음: 전부 ${m.size}개 (${Math.round((Date.now() - t0) / 1000)}초)`);
      } else {
        const since = new Date(snap.at - 3 * 60 * 1000).toISOString();
        const pages = await snapQuery({ timestamp: 'last_edited_time', last_edited_time: { on_or_after: since } });
        let ch = 0;
        for (const pg of pages) {
          const r = slim(flat(pg)), old = snap.rows.get(r.url);
          if (pg.in_trash || pg.archived || !r['date:날짜:start']) { if (old) { snap.rows.delete(r.url); ch++; } continue; }
          if (!old || JSON.stringify(old) !== JSON.stringify(r)) { snap.rows.set(r.url, r); ch++; }
        }
        snap.at = t0; if (ch) snapPack();
      }
    })().catch((e) => console.error('📅 일정 묶음 오류:', e.message)).finally(() => { snap.busy = null; });
    return snap.busy;
  }
  if (KEY && process.env.EVENT_SNAP !== 'off') {
    setTimeout(() => snapRun('full'), 3000).unref?.();
    setInterval(() => snapRun(Date.now() - snap.full > 30 * 60 * 1000 ? 'full' : 'inc'), 3 * 60 * 1000).unref?.();
  }
  const snapSoon = (() => { let t = null; return () => { clearTimeout(t); t = setTimeout(() => snapRun('inc'), 2000); }; })();
  const memo = new Map();
  const TTL = 60 * 1000;
  async function cached(key, fn) {
    const c = memo.get(key);
    if (c && Date.now() - c.at < TTL) return c.p;
    const p = fn();
    memo.set(key, { at: Date.now(), p });
    p.catch(() => memo.delete(key));
    if (memo.size > 300) memo.delete(memo.keys().next().value);
    return p;
  }
  async function run(tool, input) {
    input = input || {};
    if (tool === 'notion-query-data-sources') return cached('q' + JSON.stringify(input.data), () => query(input.data));
    if (tool === 'notion-fetch') return cached('f' + nid(input.id), () => fetchPage(input.id));
    if (tool === 'app-page') return cached('p' + nid(input.id), () => pageView(input.id));
    if (tool === 'app-files') return cached('l' + nid(input.event) + input.kind, () => listFiles(input.event, input.kind === 'photo' ? 'photo' : 'doc'));
    let out;
    try {
      if (tool === 'notion-update-page') out = await updatePage(input);
      else if (tool === 'notion-create-pages') out = await createPages(input);
      else if (tool === 'notion-delete-pages') out = await deletePages(input);
      else throw new AppError('BAD_REQUEST');
    } finally {
      if (['notion-update-page', 'notion-create-pages', 'notion-delete-pages'].includes(tool)) {
        memo.clear();
        if (tool === 'notion-delete-pages' && snap.rows) { let ch = 0; for (const id of input.page_ids || []) if (snap.rows.delete(pageUrl(id))) ch++; if (ch) snapPack(); }
        snapSoon();
      }
    }
    return out;
  }
  const errOut = (e) => { const code = e instanceof AppError ? e.code : 'NOTION_ERROR'; if (!(e instanceof AppError)) console.error('직원앱 오류:', e); return { code, error: (ERRORS[code] || ERRORS.NOTION_ERROR || [0, '오류'])[1] }; };

  // ── 비밀번호(선택) ──
  const tokFor = () => crypto.createHmac('sha256', `${process.env.TOKEN_SECRET || KEY}|staff-app`).update(PASSWORD).digest('hex');
  const authed = (req) => !PASSWORD || String(req.headers['x-app-token'] || '') === tokFor();

  // ── 화면 파일 ──
  const PUB = path.join(__dirname, 'public');
  const read = (f) => { try { return fs.readFileSync(path.join(PUB, f)); } catch { return null; } };
  const APP_HTML = read('app.html'), ICON = read('app-icon.png'), PHOTOS_HTML = read('photos.html');
  const MANIFEST = JSON.stringify({ name: '열린기획', short_name: '열린기획', start_url: '/app', scope: '/app', display: 'standalone', background_color: '#f4f2ee', theme_color: '#1d1c1a', icons: [{ src: '/app/icon.png?v=2', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] });

  return async function handle(req, res, url, ip) {
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/app' || p === '/app/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(APP_HTML || '앱 파일이 없습니다');
    }
    // 노션 페이지로 넘겨주기 (휴대폰에서 노션 앱 대신 브라우저 창으로 열리게 서버를 한 번 거침)
    const go = p.match(/^\/go\/notion\/([0-9a-f]{32})$/);
    if (req.method === 'GET' && go) { res.writeHead(302, { Location: `https://app.notion.com/p/${go[1]}`, 'Cache-Control': 'no-store' }); return res.end(); }
    if (req.method === 'GET' && p === '/app/manifest.json') { res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' }); return res.end(MANIFEST); }
    if (req.method === 'GET' && p === '/app/icon.png' && ICON) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); return res.end(ICON); }
    if (req.method === 'POST' && p === '/api/app/login') {
      if (limited(`applogin:${ip}`, 10, 60 * 1000)) return sendError(res, 'TOO_MANY');
      if (!PASSWORD) return sendJson(res, 200, { open: true });
      const body = await readJson(req).catch(() => ({}));
      const a = crypto.createHash('sha256').update(String(body.password || '')).digest(), b = crypto.createHash('sha256').update(PASSWORD).digest();
      if (!crypto.timingSafeEqual(a, b)) return sendError(res, 'BAD_PASSWORD');
      return sendJson(res, 200, { token: tokFor() });
    }
    if (req.method === 'GET' && p === '/api/app/events') {
      if (limited(`appev:${ip}`, 30, 60 * 1000)) return sendError(res, 'TOO_MANY');
      if (!KEY) return sendError(res, 'APP_NO_KEY');
      if (!authed(req)) return sendError(res, 'AUTH_REQUIRED');
      if (!snap.body) { snapRun('full'); return sendJson(res, 503, { code: 'NOT_READY', error: '일정을 모으는 중이에요' }); }
      if (url.searchParams.get('v') === String(snap.ver)) return sendJson(res, 200, { ver: snap.ver, same: true });
      const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
      return res.end(gz ? snap.gz : snap.body);
    }
    if (req.method === 'POST' && p === '/api/app/call') {
      if (limited(`app:${ip}`, 240, 60 * 1000)) return sendError(res, 'TOO_MANY');
      if (!KEY) return sendError(res, 'APP_NO_KEY');
      if (!authed(req)) return sendError(res, 'AUTH_REQUIRED');
      try {
        const { tool, input } = await readJson(req, 256 * 1024);
        return sendJson(res, 200, await run(tool, input));
      } catch (e) { return sendError(res, errOut(e).code); }
    }
    // ── 📸 사진보관함 ──
    if (req.method === 'GET' && p === '/app/photos') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(PHOTOS_HTML || '사진보관함 파일이 없습니다');
    }
    if (p.startsWith('/api/app/photos/')) {
      if (!KEY) return sendError(res, 'APP_NO_KEY');
      const okTok = !PASSWORD || String(req.headers['x-app-token'] || url.searchParams.get('t') || '') === tokFor();
      if (!okTok) return sendError(res, 'AUTH_REQUIRED');
      const ev = url.searchParams.get('event') || '';
      if (!/[0-9a-f]{32}/i.test(ev.replace(/-/g, ''))) return sendError(res, 'BAD_REQUEST');
      try {
        if (req.method === 'GET' && p === '/api/app/photos/list') {
          if (limited(`app:${ip}`, 240, 60 * 1000)) return sendError(res, 'TOO_MANY');
          return sendJson(res, 200, await photoList(ev));
        }
        if (req.method === 'POST' && p === '/api/app/photos/upload') {
          if (limited(`appup:${ip}`, 120, 60 * 1000)) return sendError(res, 'TOO_MANY');
          const data = await new Promise((ok, no) => { const ch = []; let n = 0; req.on('data', (c) => { n += c.length; if (n > PHOTO_MAX) { no(new AppError('PHOTO_TOO_BIG')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', () => no(new AppError('BAD_REQUEST'))); });
          if (!data.length) return sendError(res, 'BAD_REQUEST');
          const up = await photoUpload(url.searchParams, data); onPhotoChange(ev);
          return sendJson(res, 200, up);
        }
        if (req.method === 'POST' && p === '/api/app/photos/delete') {
          if (limited(`appdel:${ip}`, 30, 60 * 1000)) return sendError(res, 'TOO_MANY');
          const body = await readJson(req, 16 * 1024);
          const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => /^[0-9a-f-]{32,36}$/i.test(x));
          if (!ids.length) return sendError(res, 'BAD_REQUEST');
          console.log('사진보관함 삭제', nid(ev), ids.length, '장', String(body.by || '').slice(0, 20));
          const del = await photoDelete(ev, ids); onPhotoChange(ev);
          return sendJson(res, 200, del);
        }
        if (req.method === 'GET' && p === '/api/app/photos/file') {
          if (limited(`appfile:${ip}`, 600, 60 * 1000)) return sendError(res, 'TOO_MANY');
          const f = await photoBlock(ev, url.searchParams.get('b') || '');
          const r = await fetch(f.url, { signal: AbortSignal.timeout(120000) });
          if (!r.ok) return sendError(res, 'NOTION_ERROR');
          const head = { 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'private, max-age=600' };
          if (r.headers.get('content-length')) head['Content-Length'] = r.headers.get('content-length');
          if (url.searchParams.get('dl') === '1') head['Content-Disposition'] = `attachment; filename="photo${(f.name.match(/\.[a-z0-9]+$/i) || [''])[0]}"; filename*=UTF-8''${encodeURIComponent(f.name)}`;
          res.writeHead(200, head);
          return res.end(Buffer.from(await r.arrayBuffer()));
        }
        if (req.method === 'GET' && p === '/api/app/photos/zip') {
          if (limited(`appzip:${ip}`, 6, 60 * 1000)) return sendError(res, 'TOO_MANY');
          const d = await photoList(ev);
          const pick = new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean));
          const list = d.items.filter((x) => !pick.size || pick.has(x.id));
          if (!list.length) return sendError(res, 'NOT_FOUND');
          const title = `${(d.event.start || '').slice(5).replace('-', '')} ${d.event.title} 사진`.trim().replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
          return await streamZip(res, list, title);
        }
      } catch (e) { if (res.headersSent) { res.destroy(); return; } return sendError(res, errOut(e).code); }
      return sendError(res, 'NOT_FOUND');
    }
    // 사진·자료 올리기 (파일 하나씩, 20MB까지)
    if (req.method === 'POST' && p === '/api/app/upload') {
      if (!KEY) return sendError(res, 'APP_NO_KEY');
      if (!authed(req)) return sendError(res, 'AUTH_REQUIRED');
      if (limited(`appup:${ip}`, 60, 60 * 1000)) return sendError(res, 'TOO_MANY');
      try {
        const data = await new Promise((ok, no) => { const ch = []; let n = 0; req.on('data', (c) => { n += c.length; if (n > 20 * 1024 * 1024) { no(new AppError('APP_TOO_BIG')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', () => no(new AppError('BAD_REQUEST'))); });
        if (!data.length) return sendError(res, 'BAD_REQUEST');
        return sendJson(res, 200, await upload(url.searchParams, data));
      } catch (e) { return sendError(res, errOut(e).code); }
    }
    // 여러 요청을 한 번에 (휴대폰 ↔ 서버 왕복 줄이기)
    if (req.method === 'POST' && p === '/api/app/batch') {
      if (!KEY) return sendError(res, 'APP_NO_KEY');
      if (!authed(req)) return sendError(res, 'AUTH_REQUIRED');
      let calls;
      try { calls = (await readJson(req, 512 * 1024)).calls; } catch (e) { return sendError(res, 'BAD_REQUEST'); }
      if (!Array.isArray(calls) || !calls.length || calls.length > 30) return sendError(res, 'BAD_REQUEST');
      if (limited(`app:${ip}`, 240, 60 * 1000)) return sendError(res, 'TOO_MANY');
      const out = await Promise.all(calls.map((c) => run(c && c.tool, c && c.input).then((data) => ({ data }), (e) => errOut(e))));
      return sendJson(res, 200, { results: out });
    }
    return sendError(res, 'NOT_FOUND');
  };
};

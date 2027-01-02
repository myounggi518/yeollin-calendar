'use strict';
/*
 * 열린기획 월간 일정표 — Notion 읽기 전용 서버 (v2)
 * - 외부 패키지 없이 Node.js 20+ 기본 기능만 사용합니다.
 * - 원본 월간일정표에는 "조회(query)"만 합니다. 예외: 기간 행사의 「날짜별 근무」 줄 새로 만들기(쓰기 키). 그 밖의 쓰기는 「🏗️ 구조물 체크 기록」·반출장비 DB에만 합니다.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ── 설정 ────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 3000;
const NOTION_API_KEY = process.env.NOTION_API_KEY || '';
const CALENDAR_PASSWORD = process.env.CALENDAR_PASSWORD || '';
const DATA_SOURCE_ID = process.env.NOTION_DATA_SOURCE_ID || '272d2f7f-5131-8205-b193-87613435dcf2';
const NOTION_API_BASE = process.env.NOTION_API_BASE || 'https://api.notion.com'; // 테스트 때만 바꿉니다
// 구조물 체크용(쓰기): 「🏗️ 구조물 체크 기록」 DB에만 연결된 별도 통합 키. 없으면 구조물 체크 기능은 꺼집니다.
const NOTION_WRITE_KEY = process.env.NOTION_WRITE_KEY || '';
const STRUCT_DATA_SOURCE_ID = process.env.STRUCT_DATA_SOURCE_ID || '18001b84-b4c0-40ae-ba4d-f92ce77bcd7c';
// 기간 행사 + 날별 근무 테스트: 주소에 ?test=1 이 있는 화면만 테스트 DB(테스트페이지 「근무(테스트)」)를 읽습니다.
// 날별 근무 줄 만들기(쓰기)는 이 테스트 DB에만 합니다. 원본 월간일정표에는 쓰지 않습니다.
const TEST_DATA_SOURCE_ID = process.env.TEST_DATA_SOURCE_ID || '41bd2f7f-5131-81fc-b5c9-000bfe200727';
const KIND_PROP = '구분', PARENT_PROP = '상위 행사', DAYS_PROP = '날별 근무';
const KIND_EVENT = '행사', KIND_DAY = '일일근무';
const NOTION_VERSION = '2025-09-03';
const TITLE_PROP = '일정명 / Tasks';
const DATE_PROP = '날짜';
const CATEGORY_PROP = '업무속성'; // 일정 색 구분 기준 (노션 선택지 색을 그대로 사용)
const WORKERS_PROP = '근무자';
const PERSONAL_OFF_PROP = '개인휴무';
const { buildRoster, rosterMonthAllowed, ROSTER_START_MONTH, structAllowedFor } = require('./roster');
const worklog = require('./worklog');   // 근무배치표 → 개인 근무일지 엑셀

const SERVER_CACHE_MS = Number(process.env.SERVER_CACHE_MS ?? 60 * 1000); // 같은 데이터를 1분 동안 여러 직원이 공유 → Notion 호출 절약
const STALE_MAX_MS = 24 * 60 * 60 * 1000;   // Notion 장애 시 최대 24시간 전 데이터까지 대신 제공
const NOTION_TIMEOUT_MS = 10 * 1000;
const MAX_PAGES = 20;                        // 최대 2,000건
const TOKEN_DAYS = 30;                       // 암호 입력 후 30일 동안 다시 묻지 않음
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
// CALENDAR_PASSWORD를 비워두면 암호 없이 누구나 볼 수 있습니다(보기 전용). 값을 넣으면 암호 화면이 다시 켜집니다.
const AUTH_ENABLED = CALENDAR_PASSWORD.length > 0;

const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const ROSTER_HTML = fs.readFileSync(path.join(__dirname, 'public', 'roster.html'));
const CLOCK_HTML = fs.readFileSync(path.join(__dirname, 'public', 'clock.html'));
const GEAR_HTML = fs.readFileSync(path.join(__dirname, 'public', 'gear.html'));
const DELAY_HTML = fs.readFileSync(path.join(__dirname, 'public', 'delay.html'));
const POWER_HTML = fs.readFileSync(path.join(__dirname, 'public', 'power.html'));
const SPEC_HTML = fs.readFileSync(path.join(__dirname, 'public', 'spec.html'));
const DAYS_HTML = fs.readFileSync(path.join(__dirname, 'public', 'days.html'));
const ALERT_HTML = fs.readFileSync(path.join(__dirname, 'public', 'alert.html'));
const FILES_HTML = fs.readFileSync(path.join(__dirname, 'public', 'files.html'));
const VOTE_HTML = fs.readFileSync(path.join(__dirname, 'public', 'vote.html'));
const MAINT_HTML = fs.readFileSync(path.join(__dirname, 'public', 'maint.html'));
const HOLIDAY_PNG = fs.readFileSync(path.join(__dirname, 'public', 'holiday-red.png'));

// ── 공통 도구 ───────────────────────────────────────────────────────
class AppError extends Error { constructor(code) { super(code); this.code = code; } }

const ERRORS = {
  BAD_PASSWORD:      [401, '캘린더 암호가 맞지 않습니다.'],
  AUTH_REQUIRED:     [401, '암호를 다시 입력해 주세요.'],
  TOO_MANY:          [429, '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.'],
  NOT_CONFIGURED:    [503, '서버 설정(NOTION_API_KEY)이 필요합니다.'],
  NOTION_AUTH:       [502, '노션 연결 키가 유효하지 않습니다. 관리자에게 알려 주세요.'],
  NOTION_NOT_SHARED: [502, '노션 데이터베이스에 연결(통합) 권한이 없습니다. 관리자에게 알려 주세요.'],
  NOTION_RATE_LIMIT: [503, '노션 요청 한도를 잠시 초과했습니다. 곧 자동으로 다시 시도합니다.'],
  NOTION_TIMEOUT:    [504, '노션 응답이 늦습니다. 곧 자동으로 다시 시도합니다.'],
  NOTION_NETWORK:    [502, '노션 서버에 연결하지 못했습니다. 곧 자동으로 다시 시도합니다.'],
  NOTION_DOWN:       [502, '노션 서버에 일시적인 문제가 있습니다. 곧 자동으로 다시 시도합니다.'],
  NOTION_ERROR:      [502, '노션 일정 조회에 실패했습니다. 관리자에게 알려 주세요.'],
  TOO_MANY_RESULTS:  [502, '조회 결과가 너무 많습니다. 관리자에게 알려 주세요.'],
  BAD_REQUEST:       [400, '잘못된 요청입니다.'],
  COMMENT_DENIED:    [502, '노션 댓글 권한이 꺼져 있습니다. 관리자에게 알려 주세요.'],
  ALREADY_SENT:      [429, '방금 알림을 보냈습니다. 1분 뒤에 다시 보낼 수 있어요.'],
  STRUCT_DISABLED:   [503, '구조물 체크 기능이 아직 설정되지 않았습니다. 관리자에게 알려 주세요.'],
  STRUCT_NOT_ALLOWED:[400, '근무한 날(오늘까지)에만 구조물 체크를 할 수 있습니다.'],
  VOTE_CLOSED:       [409, '마감된 투표입니다.'],
  VOTE_DUP:          [409, '이미 있는 선택지입니다.'],
  VOTE_NOT_OWNER:    [403, '투표를 만든 사람만 고칠 수 있어요.'],
  VOTE_REMIND_WAIT:  [429, '방금 투표 부탁 알림을 보냈어요. 3분 뒤에 다시 보낼 수 있어요.'],
  VOTE_NOT_OWNER_DEL: [403, '투표를 만든 사람만 지울 수 있어요.'],
  VOTE_NO_TARGET:    [400, '알림 받을 사람을 한 명 이상 골라 주세요.'],
  VOTE_ALL_DONE:     [409, '모두 투표했어요! 🎉'],
  NOT_FOUND:         [404, '페이지를 찾을 수 없습니다.'],
  STOCK_OVER:        [409, '재고현황의 숫자를 넘어서면 선택할 수 없습니다.'],
  APP_NO_KEY:        [503, '직원앱 노션 키(APP_NOTION_KEY)가 아직 설정되지 않았어요. 관리자에게 알려 주세요.'],
  APP_FORBIDDEN:     [403, '직원앱에서는 이 페이지를 고칠 수 없어요.'],
  APP_TOO_BIG:       [413, '파일이 너무 커요. 20MB까지 올릴 수 있어요.'],
  PHOTO_TOO_BIG:     [413, '사진·영상이 너무 커요. 한 장에 50MB까지 올릴 수 있어요.'],
  APP_UPLOAD_FAIL:   [502, '노션에 파일을 올리지 못했어요. 파일 종류를 확인해 주세요.'],
};

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}
function sendError(res, code, extra = {}) {
  const [status, message] = ERRORS[code] || ERRORS.NOTION_ERROR;
  sendJson(res, status, { error: message, code, ...extra });
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // 임베드 제한 없음: 휴대폰 Notion 앱은 앱 내부 주소(웹 주소가 아님)에서 화면을 띄우기 때문에
  // frame-ancestors로 노션 웹 주소만 허용하면 앱에서 빈칸이 됩니다. 보기 전용 화면이라 제한하지 않습니다.
}

// 실제 접속자 IP (Render 등 프록시 뒤). 가장 오른쪽 값이 프록시가 붙인 실제 IP입니다.
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return (process.env.TRUST_PROXY !== '0' && xff.length) ? xff[xff.length - 1] : (req.socket.remoteAddress || '?');
}

// ── 요청 횟수 제한 ──────────────────────────────────────────────────
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.until) { b = { count: 0, until: now + windowMs }; buckets.set(key, b); }
  b.count++;
  return b.count > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.until) buckets.delete(k); }, 60 * 1000).unref();

// ── 로그인 토큰 (암호 자체는 브라우저에 저장하지 않음) ─────────────
// 암호나 키를 바꾸면 기존 토큰은 모두 자동으로 무효가 됩니다.
const tokenKey = () => sha256(`yeollin-token-v2|${CALENDAR_PASSWORD}|${process.env.TOKEN_SECRET || NOTION_API_KEY}`);
const sign = (payload) => crypto.createHmac('sha256', tokenKey()).update(payload).digest('base64url');
function issueToken() {
  const exp = Date.now() + TOKEN_DAYS * 24 * 60 * 60 * 1000;
  return { token: `${exp}.${sign(String(exp))}`, expiresAt: new Date(exp).toISOString() };
}
function verifyToken(req) {
  const m = /^Bearer\s+(\d{10,16})\.([\w-]{20,})$/.exec(String(req.headers.authorization || ''));
  if (!m || Number(m[1]) < Date.now()) return false;
  return safeEqual(m[2], sign(m[1]));
}

// ── 날짜 계산 (한국시간 기준) ───────────────────────────────────────
const ymd = (y, m) => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10); // m은 0부터, 범위 밖이면 자동으로 넘어감
function kstWindow(now = Date.now()) {
  const k = new Date(now + KST_OFFSET_MS);
  const y = k.getUTCFullYear(), m = k.getUTCMonth();
  return {
    from: ymd(y, m - 1),      // 지난달 1일 (포함)
    until: ymd(y, m + 2),     // 다다음 달 1일 (미포함) → 지난달·이번 달·다음 달
    queryFrom: ymd(y, m - 3), // 지난달 전에 시작해 이어지는 여러 날 일정까지 잡기 위한 여유분
  };
}
// Notion 날짜 → 한국 날짜(YYYY-MM-DD). 시간이 있는 일정은 한국시간으로 바꿔 날짜를 정합니다.
function toKstDate(s) {
  if (!s) return null;
  if (s.length === 10) return s;
  const t = Date.parse(s);
  return Number.isNaN(t) ? s.slice(0, 10) : new Date(t + KST_OFFSET_MS).toISOString().slice(0, 10);
}
function toKstTime(s) {
  if (!s || s.length === 10) return '';
  const t = Date.parse(s);
  return Number.isNaN(t) ? '' : new Date(t + KST_OFFSET_MS).toISOString().slice(11, 16);
}

// ── Notion 요청 ─────────────────────────────────────────────────────
// 월간일정표(원본)는 읽기 전용 키(NOTION_API_KEY)로 "조회"만 합니다.
// 구조물 체크 기록 DB만 별도 키(NOTION_WRITE_KEY)로 쓰기를 합니다. 이 키는 그 DB에만 연결되어 있어 원본에 쓸 수 없습니다.
async function notionRequest(method, apiPath, body, key, attempt = 0, version = NOTION_VERSION) {
  let res;
  try {
    res = await fetch(`${NOTION_API_BASE}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        'Notion-Version': version,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(NOTION_TIMEOUT_MS),
    });
  } catch (e) {
    throw new AppError(e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'NOTION_TIMEOUT' : 'NOTION_NETWORK');
  }
  if (res.status === 429 && attempt < 1) {                // 한도 초과 시 1회만, 짧게 기다렸다 재시도
    const wait = Math.min(Number(res.headers.get('retry-after')) || 1, 3);
    await sleep(wait * 1000);
    return notionRequest(method, apiPath, body, key, attempt + 1, version);
  }
  let data = null;
  try { data = await res.json(); } catch { /* JSON이 아닌 응답 */ }
  if (!res.ok) {
    console.error(`Notion API ${res.status}:`, data && data.message);
    if (res.status === 401) throw new AppError('NOTION_AUTH');
    if (res.status === 403 || res.status === 404) throw new AppError('NOTION_NOT_SHARED');
    if (res.status === 429) throw new AppError('NOTION_RATE_LIMIT');
    if (res.status >= 500) throw new AppError('NOTION_DOWN');
    throw new AppError('NOTION_ERROR');
  }
  if (!data) throw new AppError('NOTION_ERROR');
  return data;
}
async function notionQuery(body, ds = DATA_SOURCE_ID) {
  const data = await notionRequest('POST', `/v1/data_sources/${encodeURIComponent(ds)}/query`, body, NOTION_API_KEY);
  if (!Array.isArray(data.results)) throw new AppError('NOTION_ERROR');
  return data;
}

// ── 구조물 체크 (직원이 직접 체크 → 「🏗️ 구조물 체크 기록」 DB) ─────────
const STRUCT_ENABLED = !!(NOTION_WRITE_KEY && STRUCT_DATA_SOURCE_ID);
async function structQuery(filter) {
  const out = []; let cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = { page_size: 100, filter }; if (cursor) body.start_cursor = cursor;
    const d = await notionRequest('POST', `/v1/data_sources/${encodeURIComponent(STRUCT_DATA_SOURCE_ID)}/query`, body, NOTION_WRITE_KEY);
    out.push(...(d.results || []));
    if (!d.has_more) break;
    cursor = d.next_cursor;
  }
  return out;
}
const structRow = (p) => ({
  id: p.id,
  name: p.properties?.['직원']?.select?.name || '',
  date: (p.properties?.['날짜']?.date?.start || '').slice(0, 10),
  checked: !!p.properties?.['체크']?.checkbox,
});
// 한 달치 체크: { 이름: [날짜, ...] }
async function loadStructMonth(month) {
  const [y, m] = month.split('-').map(Number);
  const rows = await structQuery({ and: [
    { property: '날짜', date: { on_or_after: ymd(y, m - 1) } },
    { property: '날짜', date: { before: ymd(y, m) } },
    { property: '체크', checkbox: { equals: true } },
  ] });
  const map = {};
  for (const r of rows.map(structRow)) if (r.name && r.date) (map[r.name] ||= new Set()).add(r.date);
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, [...v].sort()]));
}
// 같은 직원·날짜는 한 줄만: 있으면 '체크'만 바꾸고, 없으면 새로 만듦
const structLocks = new Map();
async function setStruct(name, date, checked) {
  const key = `${name}|${date}`;
  while (structLocks.has(key)) await structLocks.get(key).catch(() => {});
  const job = (async () => {
    const existing = (await structQuery({ and: [
      { property: '직원', select: { equals: name } },
      { property: '날짜', date: { equals: date } },
    ] })).map(structRow);
    if (existing.length) {
      for (const r of existing) if (r.checked !== checked) {
        await notionRequest('PATCH', `/v1/pages/${r.id}`, { properties: { '체크': { checkbox: checked } } }, NOTION_WRITE_KEY);
      }
    } else if (checked) {
      await notionRequest('POST', '/v1/pages', {
        parent: { type: 'data_source_id', data_source_id: STRUCT_DATA_SOURCE_ID },
        properties: {
          '기록': { title: [{ text: { content: `${name} ${date} 구조물` } }] },
          '직원': { select: { name } },
          '날짜': { date: { start: date } },
          '체크': { checkbox: true },
        },
      }, NOTION_WRITE_KEY);
    }
  })();
  structLocks.set(key, job);
  try { await job; } finally { if (structLocks.get(key) === job) structLocks.delete(key); }
}

// ── 반출장비 (일정별 가져갈 장비) ─────────────────────────────────────
let fileCount = null;
const gear = require('./gear')({ notionRequest, key: NOTION_WRITE_KEY, AppError, onChange: () => fileCount && fileCount.soon() });

// ── 반출목록 재고 제한 (스피커·무선 세트·유선마이크) ─────────────────────
// GEAR_STOCK=all 이면 모든 일정에서 켜짐. 아니면 화면 주소에 &stock=1 이 붙은 곳(테스트페이지)에서만 켜짐.
const STOCK_ALL = process.env.GEAR_STOCK === 'all';
// 「다른 일정 불러오기」: GEAR_COPY=all 이면 모든 일정, 아니면 화면 주소에 &copy=1 이 있는 곳(테스트페이지)만
const COPY_ALL = process.env.GEAR_COPY === 'all';
// 영상 반출목록용 (따로 켬): GEAR_VSTOCK=all · GEAR_VCOPY=all, 아니면 주소에 &stock=1 · &copy=1 이 있는 화면만
const VSTOCK_ALL = process.env.GEAR_VSTOCK === 'all';
const VCOPY_ALL = process.env.GEAR_VCOPY === 'all';
// 검색형 불러오기: GEAR_CSEARCH=all 이면 모든 일정, 아니면 화면 주소에 &csearch=1 이 있는 곳(테스트페이지)만
const CSEARCH_ALL = process.env.GEAR_CSEARCH === 'all';
// 「크게 보기」 버튼(노션 임베드 안에서 전체 화면으로 열기): 모든 일정에서 켜짐. 끄려면 GEAR_BIG=off
const BIG_ALL = process.env.GEAR_BIG !== 'off';
// 「📄 복사 · 📥 붙여넣기」: 모든 일정에서 켜짐. 끄려면 GEAR_CLIP=off
const CLIP_ALL = process.env.GEAR_CLIP !== 'off';
// 기간 행사 → 날짜별 근무 칸 자동 동기화 (1분마다). 쓰기 키가 있어야 동작
const daySync = require('./days-sync')({
  notionRequest, writeKey: NOTION_WRITE_KEY, sources: [DATA_SOURCE_ID, TEST_DATA_SOURCE_ID],
  baseUrl: (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || 'https://yeollin-calendar.onrender.com').replace(/\/$/, ''),
  onChange: () => cacheStore.clear(),
});
if (NOTION_WRITE_KEY && process.env.DAY_SYNC !== 'off') daySync.start(Number(process.env.DAY_SYNC_MS) || 60 * 1000);
const maintView = require('./maint-view')({ notionRequest, readKey: NOTION_API_KEY, writeKey: NOTION_WRITE_KEY, companyDs: DATA_SOURCE_ID, AppError });
// 정비 날별 카드 나누기 — 노션 2주 보드용(여러 날 정비를 날짜마다 카드로). 끄려면 MAINT_SYNC=off
const maintSync = require('./maint-sync')({
  notionRequest, key: NOTION_WRITE_KEY,
  sources: (process.env.MAINT_SOURCES || '424d2f7f-5131-8191-b822-000bf86fdc30,424d2f7f-5131-81a8-b089-000b5418da90').split(',').map((s) => s.trim()).filter(Boolean),
});
if (NOTION_WRITE_KEY && process.env.MAINT_SYNC !== 'off') maintSync.start(Number(process.env.MAINT_SYNC_MS) || 60 * 1000);
// 사전미팅·현장사진 하위 페이지 제목에 파일 개수 표시 (2분마다). 끄려면 FILE_COUNT=off
fileCount = require('./file-count')({ notionRequest, key: NOTION_WRITE_KEY, sources: [DATA_SOURCE_ID, TEST_DATA_SOURCE_ID], gearCounts: () => gear.sourceCounts() });
if (NOTION_WRITE_KEY) setTimeout(() => gear.warm(), 3000);   // 불러오기 목록용 최근 반출 줄·장비 목록 미리 읽어 두기
// 반출목록·달력 첫 화면: 일정 목록을 50초마다 미리 읽어 둠 → 1분 캐시가 비지 않아 누구도 노션 조회를 기다리지 않음
if (NOTION_API_KEY) { const warmEv = () => getEvents(false).catch(() => {}); setTimeout(warmEv, 4000); setInterval(warmEv, 50 * 1000).unref(); }
// 📸 사진보관함 붙이기(행사현장사진 → 사진보관함). PHOTO_BOX=all(기본)이면 모든 일정, test면 테스트 표만, off면 끔
const PHOTO_BOX = process.env.PHOTO_BOX || 'all';
const photoBox = require('./photo-box')({
  notionRequest, key: NOTION_WRITE_KEY,
  sources: PHOTO_BOX === 'all' ? [DATA_SOURCE_ID, TEST_DATA_SOURCE_ID] : [TEST_DATA_SOURCE_ID],
  since: process.env.PHOTO_BOX_SINCE || '2026-10-21',
  people: { ee67a09c194e435987c052824f1f049c: '이득영', '407d872b594c81bfa6ac000296f2dffc': '양정모', '409d872b594c81c78d5e00020ac6b2b6': '안준용', '38cd872b594c81ef87c8000274048c5c': '정명기', e3480cd3189343dd9a4cd2e479f3ba30: '조인기', '405d872b594c81b59791000263a9a564': '정덕수', '408d872b594c8198a46f0002975539ef': '윤상묵', '408d872b594c81739b4f0002a23e9336': '김상연', '408d872b594c81e697bc0002d55a099c': '이영범', '31dd872b594c8180b1af00024405d40d': '김영인' },
  onNew: (x) => notifyPhotos(x),   // 새 사진이 올라오면 전 직원 노션 댓글 멘션 (PHOTO_NOTIFY=off 로 끔)
  baseUrl: (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || 'https://yeollin-calendar.onrender.com').replace(/\/$/, ''),
});
if (NOTION_WRITE_KEY && PHOTO_BOX !== 'off') photoBox.start(2 * 60 * 1000);
if (NOTION_WRITE_KEY && process.env.FILE_COUNT !== 'off') fileCount.start(Number(process.env.FILE_COUNT_MS) || 2 * 60 * 1000);
// 행사 자료 모아 보기 (날별 근무 줄에서도 상위 행사의 파일이 바로 보이게) — 읽기만 함
const files = require('./files')({ notionRequest, keys: [NOTION_API_KEY, NOTION_WRITE_KEY] });
const stock = require('./stock')({ notionRequest, keys: [NOTION_API_KEY, NOTION_WRITE_KEY], AppError });
if (NOTION_API_KEY || NOTION_WRITE_KEY) stock.start(4 * 60 * 1000);   // 재고표를 4분마다 미리 읽어 둠
const overlaps = (a, b) => a.startDate <= b.endDate && b.startDate <= a.endDate;
const evLabel = (e) => { const [, m, d] = e.startDate.split('-').map(Number); return `${m}/${d} ${e.title}`; };
// 이 일정과 기간이 겹치는 다른 일정들이 품목별(재고 키)로 쓰는 수량
async function stockState(ev, cal) {
  const catalog = await gear.getCatalog();
  const items = await stock.limits(catalog);
  const others = cal.events.filter((e) => gear.normId(e.id) !== gear.normId(ev.id) && overlaps(e, ev));
  const byEv = Object.fromEntries(others.map((e) => [gear.normId(e.id), e]));
  const rows = others.length ? await gear.listRowsFor(others.map((e) => e.id)) : [];
  const used = {};
  for (const r of rows) {
    const it = r.gear && items[r.gear];
    if (!it || !(r.qty > 0 || r.box > 0) || !byEv[r.ev]) continue;
    const u = (used[it.key] ||= { qty: 0, box: 0, uses: [] });
    u.qty += r.qty || 0; u.box += r.box || 0;
    const t = evLabel(byEv[r.ev]);
    const prev = u.uses.find((x) => x.t === t);
    if (prev) { prev.q += r.qty || 0; prev.b += r.box || 0; } else u.uses.push({ t, q: r.qty || 0, b: r.box || 0 });
  }
  return { items, used };
}
// 재고가 걸린 저장은 한 줄로 세워 처리 (두 일정에서 동시에 마지막 1대를 잡지 않게)
let stockChain = Promise.resolve();
function withStockLock(fn) {
  const job = stockChain.then(fn, fn);
  stockChain = job.catch(() => {});
  return job;
}

// ── 반출목록 작성 완료 알림: 일정 페이지에 댓글을 달고 직원을 @멘션 → 노션 앱 알림 ──
// 근무 DB에 연결된 읽기 통합(NOTION_API_KEY)이 「댓글 쓰기」 권한으로 댓글만 답니다(페이지 내용은 건드리지 않음).
const NOTIFY_STAFF = [   // 노션 멤버 중 알림 받을 사람 (김광큰·jeongseonghun 제외 — 명기님 요청). 작성자 목록도 이 순서
  ['이이사', 'ee67a09c-194e-4359-87c0-52824f1f049c'], ['양정모', '407d872b-594c-81bf-a6ac-000296f2dffc'],
  ['안준용', '409d872b-594c-81c7-8d5e-00020ac6b2b6'], ['정명기', '38cd872b-594c-81ef-87c8-000274048c5c'],
  ['조인기', 'e3480cd3-1893-43dd-9a4c-d2e479f3ba30'], ['정덕수', '405d872b-594c-81b5-9791-000263a9a564'],
  ['윤상묵', '408d872b-594c-8198-a46f-0002975539ef'], ['김상연', '408d872b-594c-8173-9b4f-0002a23e9336'],
  ['이영범', '408d872b-594c-81e6-97bc-0002d55a099c'], ['김영인', '31dd872b-594c-8180-b1af-00024405d40d'],
  ['열린기획', '406d872b-594c-813d-ac11-0002b2fad244', 'noAuthor'],   // 회사 계정: 알림만 받고 작성자 목록엔 안 보임
];
const AUTHORS = NOTIFY_STAFF.filter((x) => !x[2]).map(([n]) => n);
const lastNotify = new Map();
// 노션에서 찾을 수 없는 사용자(퇴사·권한 없음)는 빼고 멘션 — 한 명 때문에 전체 알림이 실패하지 않도록
const userOk = new Map();
async function validStaff(list) {
  const out = [];
  for (const x of list) {
    if (!userOk.has(x[1])) {
      try { await notionRequest('GET', `/v1/users/${x[1]}`, null, NOTION_API_KEY); userOk.set(x[1], true); }
      catch (e) { userOk.set(x[1], false); console.error(`알림 대상 사용자 확인 실패: ${x[0]}`); }
    }
    if (userOk.get(x[1])) out.push(x);
  }
  return out;
}
// 알림 댓글: 멘션으로 알림을 보낸 뒤, NOTIFY_HIDE_MS 뒤에 댓글을 고쳐 멘션(받는 사람)을 지우고 문구만 남김
// 멘션 지우기는 끔 (2026-12-05): 1분 뒤 멘션을 지우면 노션이 미뤄 둔 푸시가 취소돼 일부 직원이 못 받음.
// 다시 켜려면 GEAR_NOTIFY_HIDE=force
const NOTIFY_HIDE_ALL = process.env.GEAR_NOTIFY_HIDE === 'force';
const NOTIFY_HIDE_MS = Number(process.env.GEAR_NOTIFY_HIDE_MS) || 60 * 1000;
const COMMENT_EDIT_VERSION = '2026-03-11';   // 댓글 수정(PATCH /v1/comments)은 새 API 버전에서 지원
async function notifyGear(ev, screen, name, count, test, hide) {
  const k = `${gear.normId(ev.id)}:${screen}${test ? ':test' : ''}`;
  if (Date.now() - (lastNotify.get(k) || 0) < 60 * 1000) throw new AppError('ALREADY_SENT');
  lastNotify.set(k, Date.now());
  const [y, m, d] = ev.startDate.split('-').map(Number);
  const w = '일월화수목금토'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const icon = screen === '영상' ? '🎬' : '🔊';
  const head = hide
    ? `${test ? '[테스트] ' : ''}${icon} ${m}/${d}(${w}) ${ev.title} · 작성자 ${name} · ${screen}장비 반출목록 확인 바랍니다`
    : `${test ? '[테스트] ' : ''}${icon} ${m}/${d}(${w}) ${ev.title} — ${screen}장비 반출목록 작성 완료 · 작성자 ${name}${count ? ` · ${count}종` : ''}`;
  const build = (list) => {
    const rich = [{ type: 'text', text: { content: head + '\n' } }];
    list.forEach(([, id], i) => {
      rich.push({ type: 'mention', mention: { type: 'user', user: { id } } });
      if (i < list.length - 1) rich.push({ type: 'text', text: { content: ' ' } });
    });
    return rich;
  };
  const targets = test ? NOTIFY_STAFF.filter(([n]) => n === name) : NOTIFY_STAFF;
  const post = (list) => notionRequest('POST', '/v1/comments', { parent: { page_id: ev.id }, rich_text: build(list) }, NOTION_API_KEY);
  try {
    let c;
    try { c = await post(targets); }
    catch (e) {   // 멘션 대상 중 노션이 못 찾는 사람이 있으면 빼고 다시
      const ok = await validStaff(targets);
      if (!ok.length || ok.length === targets.length) throw e;
      c = await post(ok);
    }
    if (hide && c && c.id) setTimeout(() => {   // 알림이 나간 뒤 받는 사람 목록을 지움
      notionRequest('PATCH', `/v1/comments/${c.id}`, { rich_text: [{ type: 'text', text: { content: head } }] }, NOTION_API_KEY, 0, COMMENT_EDIT_VERSION)
        .then(() => console.log(`알림 댓글 멘션 지움: ${ev.title}`))
        .catch((e) => console.error('알림 댓글 수정 실패:', e.code || e.message));
    }, NOTIFY_HIDE_MS);
  } catch (e) {
    lastNotify.delete(k);
    if (e instanceof AppError && e.code === 'NOTION_NOT_SHARED') throw new AppError('COMMENT_DENIED');
    throw e;
  }
}
// 📸 새 사진 알림: 행사 일정 페이지에 전 직원 멘션 댓글 (photo-box가 사진이 늘면 5분 모았다가 부름, 밤 10시~아침 8시는 아침에)
async function notifyPhotos({ event, title, start, add, n }) {
  if (process.env.PHOTO_NOTIFY === 'off' || !NOTION_API_KEY) return;
  let when = '';
  if (start) { const [y, m, d] = start.split('-').map(Number); when = `${m}/${d}(${'일월화수목금토'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}) `; }
  const head = `📸 ${when}${title} — 새 사진 ${add}장이 올라왔어요 (모두 ${n}장) · 열린앱 「📸 사진」에서 보고 한꺼번에 저장할 수 있어요\n`;
  const build = (list) => {
    const rich = [{ type: 'text', text: { content: head } }];
    list.forEach(([, id], i) => { rich.push({ type: 'mention', mention: { type: 'user', user: { id } } }); if (i < list.length - 1) rich.push({ type: 'text', text: { content: ' ' } }); });
    return rich;
  };
  const pageId = event.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const post = (list) => notionRequest('POST', '/v1/comments', { parent: { page_id: pageId }, rich_text: build(list) }, NOTION_API_KEY);
  try { await post(NOTIFY_STAFF); }
  catch (e) { const ok = await validStaff(NOTIFY_STAFF); if (!ok.length || ok.length === NOTIFY_STAFF.length) throw e; await post(ok); }
  console.log(`새 사진 알림: ${title} +${add}장`);
}
// ── 휴무 카드 빨간 띠 (10분마다) ──
const holiday = require('./holiday')({
  notionRequest, writeKey: NOTION_WRITE_KEY, dataSourceId: DATA_SOURCE_ID,
  baseUrl: (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || 'https://yeollin-calendar.onrender.com').replace(/\/$/, ''),
});
if (NOTION_WRITE_KEY && process.env.HOLIDAY_COVER !== 'off') holiday.start(Number(process.env.HOLIDAY_COVER_MS) || 10 * 60 * 1000);

// ── 메인페이지 지킴이 (10분마다): 메인으로 빠져나온 근무 일정을 근무 DB로 되돌리고 명기님께 댓글 알림 ──
const guard = require('./guard')({
  notionRequest, writeKey: NOTION_WRITE_KEY, readKey: NOTION_API_KEY, dataSourceId: DATA_SOURCE_ID,
  mainPageId: process.env.MAIN_PAGE_ID || '55bd2f7f513182c584b701fcbc75bd01',
  notifyUserId: '38cd872b-594c-81ef-87c8-000274048c5c', moveVersion: COMMENT_EDIT_VERSION,
});
if (NOTION_WRITE_KEY && process.env.MAIN_GUARD !== 'off') guard.start(Number(process.env.MAIN_GUARD_MS) || 10 * 60 * 1000);

// ── 🗳️ 투표 게시판 ──
const vote = require('./vote')({
  notionRequest, writeKey: NOTION_WRITE_KEY, readKey: NOTION_API_KEY, staff: NOTIFY_STAFF, AppError,
  baseUrl: (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || 'https://yeollin-calendar.onrender.com').replace(/\/$/, ''),
  commentVersion: COMMENT_EDIT_VERSION, hideMs: NOTIFY_HIDE_MS,
});
if (NOTION_WRITE_KEY && process.env.VOTE_CHECK !== 'off') vote.start(Number(process.env.VOTE_CHECK_MS) || 5 * 60 * 1000);

// ── 재고 부족 알림 버튼 (장비리스트 페이지에 embed): 그 페이지에 댓글 + 직원 전체 멘션 → 1분 뒤 멘션 지움 ──
// 허용된 페이지만 (아무 페이지에나 댓글을 달 수 없게)
const ALERT_PAGES = {
  '423d2f7f51318167b343f00ec2c9b911': '🛍️ 비닐',
};
const lastAlert = new Map();
async function stockAlert(pageId, name) {
  const label = ALERT_PAGES[pageId];
  if (Date.now() - (lastAlert.get(pageId) || 0) < 60 * 1000) throw new AppError('ALREADY_SENT');
  lastAlert.set(pageId, Date.now());
  const head = `${label} 재고 부족 · 작성자 ${name} · 확인 바랍니다`;
  const build = (list) => {
    const rich = [{ type: 'text', text: { content: head + '\n' } }];
    list.forEach(([, id], i) => { rich.push({ type: 'mention', mention: { type: 'user', user: { id } } }); if (i < list.length - 1) rich.push({ type: 'text', text: { content: ' ' } }); });
    return rich;
  };
  const post = (list) => notionRequest('POST', '/v1/comments', { parent: { page_id: pageId }, rich_text: build(list) }, NOTION_API_KEY);
  try {
    let c;
    try { c = await post(NOTIFY_STAFF); }
    catch (e) { const ok = await validStaff(NOTIFY_STAFF); if (!ok.length || ok.length === NOTIFY_STAFF.length) throw e; c = await post(ok); }
    if (c && c.id) setTimeout(() => {
      notionRequest('PATCH', `/v1/comments/${c.id}`, { rich_text: [{ type: 'text', text: { content: head } }] }, NOTION_API_KEY, 0, COMMENT_EDIT_VERSION)
        .catch((e) => console.error('재고 알림 댓글 수정 실패:', e.code || e.message));
    }, NOTIFY_HIDE_MS);
  } catch (e) {
    lastAlert.delete(pageId);
    if (e instanceof AppError && e.code === 'NOTION_NOT_SHARED') throw new AppError('COMMENT_DENIED');
    throw e;
  }
}


// 업무속성(선택/상태/다중선택) → { name, color }. 비어 있으면 null
const NOTION_COLORS = new Set(['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']);
function readCategory(prop) {
  if (!prop) return null;
  const opt = prop.select || prop.status || (Array.isArray(prop.multi_select) ? prop.multi_select[0] : null);
  if (!opt || !opt.name) return null;
  return { name: String(opt.name).slice(0, 40), color: NOTION_COLORS.has(opt.color) ? opt.color : 'default' };
}

const relIds = (prop) => (prop && Array.isArray(prop.relation) ? prop.relation.map((r) => r.id) : []);
// 근무자(다중선택/선택/글자) → 한 줄 글자. 근무배치표 이름 찾기에 사용
function readText(prop) {
  if (!prop) return '';
  if (Array.isArray(prop.multi_select)) return prop.multi_select.map((o) => o.name).join(' ');
  if (prop.select) return prop.select.name || '';
  if (prop.status) return prop.status.name || '';
  if (Array.isArray(prop.rich_text)) return prop.rich_text.map((x) => x.plain_text).join('');
  if (Array.isArray(prop.title)) return prop.title.map((x) => x.plain_text).join('');
  return '';
}

// w = { from, until(미포함), queryFrom } 범위와 겹치는 일정 (근무자·개인휴무 포함)
async function loadFromNotion(w, test = false) {
  const filter = { and: [
    { property: DATE_PROP, date: { on_or_after: w.queryFrom } },
    { property: DATE_PROP, date: { before: w.until } },
  ] };
  const pages = [];
  let cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = { page_size: 100, filter };
    if (cursor) body.start_cursor = cursor;
    const data = await notionQuery(body, test ? TEST_DATA_SOURCE_ID : DATA_SOURCE_ID);
    pages.push(...data.results);
    if (!data.has_more) { cursor = null; break; }
    cursor = data.next_cursor;
  }
  if (cursor) throw new AppError('TOO_MANY_RESULTS');

  const events = [];
  for (const p of pages) {
    const d = p.properties && p.properties[DATE_PROP] && p.properties[DATE_PROP].date;
    if (!d || !d.start) continue;
    const startDate = toKstDate(d.start);
    const endDate = d.end ? toKstDate(d.end) : startDate;    // Notion의 종료일은 "그날 포함"입니다
    if (startDate >= w.until || endDate < w.from) continue;  // 3개월 범위와 겹치는 일정만
    const title = ((p.properties[TITLE_PROP] && p.properties[TITLE_PROP].title) || [])
      .map((x) => x.plain_text).join('').trim() || '제목 없음';
    events.push({
      id: p.id, title, startDate, endDate: endDate < startDate ? startDate : endDate, time: toKstTime(d.start), url: p.url,
      category: readCategory(p.properties[CATEGORY_PROP]),
      workers: readText(p.properties[WORKERS_PROP]),
      personalOff: readText(p.properties[PERSONAL_OFF_PROP]),
      // 구분(행사/일일근무)과 연결: 원본 DB에는 이 칸이 없어 빈 값이 됩니다(지금과 똑같이 동작)
      kind: readText(p.properties[KIND_PROP]),
      parent: relIds(p.properties[PARENT_PROP])[0] || null,
      dayCount: relIds(p.properties[DAYS_PROP]).length,
    });
  }
  events.sort((a, b) => (a.startDate.localeCompare(b.startDate)) || (a.time.localeCompare(b.time)) || a.title.localeCompare(b.title, 'ko'));
  return { events, range: { from: w.from, until: w.until }, fetchedAt: new Date().toISOString() };
}

// 서버 캐시 + 동시 요청 묶기: 여러 직원이 동시에 열어도 같은 범위의 Notion 조회는 한 번만 나갑니다.
const cacheStore = new Map();   // key → { data, at }
const inflightStore = new Map(); // key → promise
async function cached(key, loader) {
  const c = cacheStore.get(key);
  if (c && Date.now() - c.at < SERVER_CACHE_MS) return c.data;
  if (inflightStore.has(key)) return inflightStore.get(key);
  const promise = loader()
    .then((data) => { cacheStore.set(key, { data, at: Date.now() }); return data; })
    .finally(() => inflightStore.delete(key));
  inflightStore.set(key, promise);
  return promise;
}
function staleFor(key) {
  const c = cacheStore.get(key);
  return c && Date.now() - c.at < STALE_MAX_MS ? c.data : null;
}
setInterval(() => { const now = Date.now(); for (const [k, c] of cacheStore) if (now - c.at > STALE_MAX_MS) cacheStore.delete(k); }, 60 * 60 * 1000).unref();

// 달력용: 근무자 등 달력에 필요 없는 칸은 빼고 보냄
// 달력·반출표용: 날별 근무 줄은 빼고 행사(기간 일정)만 → 기간 막대 하나, 반출표·재고도 행사 기간 전체 기준
async function getEvents(test = false) {
  const w = kstWindow();
  const key = `${test ? 't:' : ''}cal:${w.from}`;
  return cached(key, async () => {
    const d = await loadFromNotion(w, test);
    return { ...d, events: d.events.filter((e) => e.kind !== KIND_DAY).map(({ workers, personalOff, ...e }) => e) };
  });
}

// 근무배치표용: 한 달 (그 달에 걸친 여러 날 일정 포함)
// 근무배치표용: 날별 근무 줄이 있는 행사는 행사 줄 대신 날별 근무 줄로 셈 → 날마다 다른 근무자가 정확히 들어감
async function getRoster(month, test = false) {
  const [y, m] = month.split('-').map(Number);
  const w = { from: ymd(y, m - 1), until: ymd(y, m), queryFrom: ymd(y, m - 3) };
  return cached(`${test ? 't:' : ''}roster:${month}`, async () => {
    const [d, struct] = await Promise.all([
      loadFromNotion(w, test),
      (STRUCT_ENABLED && !test) ? loadStructMonth(month).catch((e) => { console.error('구조물 기록 조회 실패:', e.code || e.message); return undefined; }) : null,
    ]);
    return buildRoster(month, { ...d, events: d.events.filter((e) => !(e.kind === KIND_EVENT && e.dayCount > 0)) }, Date.now(), struct);
  });
}

// ── 날별 근무: 기간 행사의 날짜별 근무 줄 보기·만들기 (근무 DB·테스트 DB) ──
const datesBetween = (a, b) => { const out = []; for (let t = Date.parse(a + 'T00:00:00Z'), e = Date.parse(b + 'T00:00:00Z'); t <= e && out.length < 62; t += 864e5) out.push(new Date(t).toISOString().slice(0, 10)); return out; };
async function loadDays(eventId) {
  const p = await notionRequest('GET', `/v1/pages/${eventId}`, null, NOTION_API_KEY);
  const ds = gear.normId(p.parent && p.parent.data_source_id);   // 근무 DB(원본) 또는 테스트 DB의 일정만
  if (ds !== gear.normId(DATA_SOURCE_ID) && ds !== gear.normId(TEST_DATA_SOURCE_ID)) throw new AppError('BAD_REQUEST');
  const dsId = ds === gear.normId(TEST_DATA_SOURCE_ID) ? TEST_DATA_SOURCE_ID : DATA_SOURCE_ID;
  const d = p.properties[DATE_PROP] && p.properties[DATE_PROP].date;
  if (!d || !d.start) throw new AppError('BAD_REQUEST');
  const start = toKstDate(d.start), end = d.end ? toKstDate(d.end) : start;
  const title = readText(p.properties[TITLE_PROP]).trim() || '제목 없음';
  const q = await notionQuery({ page_size: 100, filter: { property: PARENT_PROP, relation: { contains: p.id } } }, dsId);
  const rows = q.results.map((r) => ({
    id: r.id, url: r.url,
    date: toKstDate(r.properties[DATE_PROP] && r.properties[DATE_PROP].date && r.properties[DATE_PROP].date.start),
    workers: readText(r.properties[WORKERS_PROP]), time: readText(r.properties['출근시간']),
  }));
  const days = datesBetween(start, end).map((date) => ({ date, rows: rows.filter((r) => r.date === date) }));
  const outside = rows.filter((r) => r.date < start || r.date > end);
  return { event: { id: p.id, url: p.url, title, start, end, category: readCategory(p.properties[CATEGORY_PROP]), place: readText(p.properties['장소']) }, days, outside, dsId };
}
// 「빠진 날짜 근무 만들기」(수동) — 자동 동기화를 바로 한 번 돌림
async function createDays(eventId) {
  const before = await loadDays(eventId);
  await daySync.syncAll();
  const after = await loadDays(eventId);
  const count = (d) => d.days.reduce((n, x) => n + x.rows.length, 0);
  return { created: Math.max(0, count(after) - count(before)), ...after };
}

// ── 요청 처리 ───────────────────────────────────────────────────────
function readJson(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new AppError('BAD_REQUEST')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new AppError('BAD_REQUEST')); } });
    req.on('error', () => reject(new AppError('BAD_REQUEST')));
  });
}

const holidaysApi = require('./holidays')({ sendJson });
const staffApp = require('./staff-app')({ notionRequest, AppError, readJson, sendJson, sendError, limited, ERRORS, onPhotoChange: (id) => photoBox.touch(id) });

async function handle(req, res) {
  setSecurityHeaders(res);
  const url = new URL(req.url, 'http://x');
  const ip = clientIp(req);

  if (req.method === 'GET' && ['/', '/index.html', '/calendar', '/calendar.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(INDEX_HTML);
  }
  if (req.method === 'GET' && url.pathname === '/healthz') return sendJson(res, 200, { ok: true });

  // ── 직원앱 ──
  // 열린앱 「📸 사진」 앨범 목록 (행사별, 최근 순)
  if (req.method === 'GET' && url.pathname === '/api/holidays') return holidaysApi(req, res);
  if (req.method === 'GET' && url.pathname === '/api/app/photos/albums') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ready: photoBox.status().backfilled, items: photoBox.albumList({ test: url.searchParams.get('test') === '1' }) }));
    return;
  }
  if (url.pathname === '/app' || url.pathname.startsWith('/app/') || url.pathname.startsWith('/api/app/') || url.pathname.startsWith('/go/notion/')) return staffApp(req, res, url, ip);

  if (req.method === 'POST' && url.pathname === '/api/login') {
    if (limited(`login:${ip}`, 10, 60 * 1000) || limited('login:all', 100, 10 * 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!AUTH_ENABLED) return sendJson(res, 200, { open: true });
    if (!NOTION_API_KEY) return sendError(res, 'NOT_CONFIGURED');
    const body = await readJson(req);
    if (typeof body.password !== 'string' || !safeEqual(body.password, CALENDAR_PASSWORD)) return sendError(res, 'BAD_PASSWORD');
    return sendJson(res, 200, issueToken());
  }

  if (req.method === 'GET' && ['/clock', '/clock.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(CLOCK_HTML);
  }

  if (req.method === 'GET' && ['/roster', '/roster.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(ROSTER_HTML);
  }

  // ── 날별 근무 (테스트) ──
  if (req.method === 'GET' && ['/days', '/days.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(DAYS_HTML);
  }
  if (url.pathname === '/api/days' || url.pathname === '/api/days/create') {
    if (limited(`days:${ip}`, 30, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!NOTION_API_KEY || !NOTION_WRITE_KEY) return sendError(res, 'NOT_CONFIGURED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    const eventId = gear.normId(url.searchParams.get('event'));
    if (!gear.isId(eventId)) return sendError(res, 'BAD_REQUEST');
    try {
      if (req.method === 'GET' && url.pathname === '/api/days') return sendJson(res, 200, await loadDays(eventId));
      if (req.method === 'POST' && url.pathname === '/api/days/create') {
        const r = await createDays(eventId);
        console.log(`날별 근무 만들기: ${r.event.title} (${r.created}줄)`);
        return sendJson(res, 200, r);
      }
      return sendError(res, 'NOT_FOUND');
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('Unexpected:', e);
      return sendError(res, code);
    }
  }

  // ── 행사 자료 모아 보기 (읽기 전용) ──
  if (req.method === 'GET' && ['/files', '/files.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(FILES_HTML);
  }
  if (req.method === 'GET' && url.pathname === '/api/files') {
    if (limited(`files:${ip}`, 60, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!NOTION_API_KEY && !NOTION_WRITE_KEY) return sendError(res, 'NOT_CONFIGURED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    const eventId = gear.normId(url.searchParams.get('event'));
    if (!gear.isId(eventId)) return sendError(res, 'BAD_REQUEST');
    try { return sendJson(res, 200, await files.load(eventId)); }
    catch (e) {
      const code = e instanceof AppError ? e.code : (e && e.code) || 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('자료 보기 실패:', e.code || e.message);
      return sendError(res, ERRORS[code] ? code : 'NOTION_ERROR');
    }
  }

  // 사진보관함 화면(embed) 블록 목록 — ?days=2 면 최근 2일에 생긴 것만. 노션 앱 예약 작업이 크기 키울 때 씀
  if (req.method === 'GET' && url.pathname === '/api/photo-box/embeds') {
    const days = Number(url.searchParams.get('days')) || 0;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ...photoBox.status(), items: photoBox.embedList(days) }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/guard/status') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(guard.status()));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/holiday-red.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' });
    return res.end(HOLIDAY_PNG);
  }
  // ── 🗳️ 투표 게시판 ──
  // ── 정비 전용 화면 (정비일정현황 임베드): 회사일정은 흐리게·읽기만, 정비는 노션으로 열기 ──
  if (req.method === 'GET' && ['/maint', '/maint.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(MAINT_HTML);
  }
  if (req.method === 'GET' && url.pathname === '/api/maint') {
    if (limited(`maint:${ip}`, 60, 60 * 1000)) return sendError(res, 'TOO_MANY');
    const team = String(url.searchParams.get('team') || ''), from = String(url.searchParams.get('from') || ''), to = String(url.searchParams.get('to') || '');
    const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
    if (!okDate(from) || !okDate(to) || to < from || (Date.parse(to) - Date.parse(from)) > 80 * 864e5) return sendError(res, 'BAD_REQUEST');
    try { return sendJson(res, 200, await maintView.load(team, from, to)); }
    catch (e) { if (!(e instanceof AppError)) console.error('정비 화면:', e); return sendError(res, e instanceof AppError ? e.code : 'NOTION_ERROR'); }
  }
  if (req.method === 'POST' && url.pathname === '/api/maint/add') {
    if (limited(`maintadd:${ip}`, 20, 60 * 1000)) return sendError(res, 'TOO_MANY');
    try {
      const body = (await readJson(req, 8 * 1024)) || {};
      const team = String(body.team || ''), date = String(body.date || ''), title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Math.abs(Date.parse(date) - Date.parse(today)) > 400 * 864e5) return sendError(res, 'BAD_REQUEST');
      return sendJson(res, 200, await maintView.add(team, date, title));
    } catch (e) { if (!(e instanceof AppError)) console.error('정비 추가:', e); return sendError(res, e instanceof AppError ? e.code : 'NOTION_ERROR'); }
  }
  if (req.method === 'GET' && ['/vote', '/vote.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(VOTE_HTML);
  }
  if (url.pathname.startsWith('/api/vote')) {
    if (limited(`vote:${ip}`, 90, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!NOTION_WRITE_KEY) return sendError(res, 'NOT_CONFIGURED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    try {
      if (req.method === 'GET' && url.pathname === '/api/vote') return sendJson(res, 200, await vote.list());
      if (req.method === 'POST') {
        const body = (await readJson(req, 16 * 1024)) || {};
        const name = String(body.name || '').trim().slice(0, 30);
        if (!vote.authors.includes(name)) return sendError(res, 'BAD_REQUEST');
        if (url.pathname === '/api/vote/cast') return sendJson(res, 200, await vote.cast(vote.normId(body.option), name));
        if (url.pathname === '/api/vote/option') { await vote.addOption(vote.normId(body.poll), body.title); return sendJson(res, 200, { ok: true }); }
        if (url.pathname === '/api/vote/delete') { await vote.deletePoll(vote.normId(body.poll), name); return sendJson(res, 200, { ok: true }); }
        if (url.pathname === '/api/vote/remind') return sendJson(res, 200, await vote.remind(vote.normId(body.poll), name, body.to));
        if (url.pathname === '/api/vote/info') { await vote.editInfo(vote.normId(body.poll), name, body.desc, body.links); return sendJson(res, 200, { ok: true }); }
        if (url.pathname === '/api/vote/create') {
          if (limited(`votecreate:${ip}`, 5, 60 * 1000)) return sendError(res, 'TOO_MANY');
          const r = await vote.create({ title: body.title, options: body.options, deadline: body.deadline, name, desc: body.desc, links: body.links, notify: body.notify });
          console.log(`새 투표: ${body.title} by ${name}`);
          return sendJson(res, 200, r);
        }
      }
      return sendError(res, 'NOT_FOUND');
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('Unexpected:', e);
      return sendError(res, code);
    }
  }

  // ── 재고 부족 알림 버튼 ──
  if (req.method === 'GET' && url.pathname === '/alert') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(ALERT_HTML);
  }
  if (url.pathname === '/api/alert') {
    if (limited(`alert:${ip}`, 20, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!NOTION_API_KEY) return sendError(res, 'STRUCT_DISABLED');
    try {
      const page = String(url.searchParams.get('page') || '').replace(/-/g, '').toLowerCase();
      if (!ALERT_PAGES[page]) return sendError(res, 'BAD_REQUEST');
      if (req.method === 'GET') {
        let access = true;   // 알림 통합이 이 페이지에 연결돼 있는지 (안 돼 있으면 댓글을 못 닮)
        try { await notionRequest('GET', `/v1/pages/${page}`, null, NOTION_API_KEY); } catch (e) { access = false; }
        return sendJson(res, 200, { label: ALERT_PAGES[page], authors: AUTHORS, access });
      }
      if (req.method === 'POST') {
        const body = (await readJson(req)) || {};
        const name = String(body.name || '').trim().slice(0, 30);
        if (!AUTHORS.includes(name)) return sendError(res, 'BAD_REQUEST');
        await stockAlert(page, name);
        console.log(`재고 부족 알림: ${ALERT_PAGES[page]} by ${name}`);
        return sendJson(res, 200, { ok: true });
      }
      return sendError(res, 'BAD_REQUEST');
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('Unexpected:', e);
      return sendError(res, code);
    }
  }

  // ── 기술지원 › 음향 › 딜레이 도면판 (서버 기능 없음, 저장은 각 기기 안) ──
  if (req.method === 'GET' && ['/delay', '/delay.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(DELAY_HTML);
  }
  // ── 기술지원 › 전선 굵기·전기 계산표 (서버 기능 없음) ──
  if (req.method === 'GET' && ['/power', '/power.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(POWER_HTML);
  }
  // ── 기술지원 › 스피커 스펙 (서버 기능 없음) ──
  if (req.method === 'GET' && ['/spec', '/spec.html'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(SPEC_HTML);
  }
  // ── 반출장비 ──
  if (req.method === 'GET' && ['/gear', '/gear.html', '/vgear'].includes(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(GEAR_HTML);
  }
  if (url.pathname.startsWith('/api/gear')) {
    const test = url.searchParams.get('test') === '1';
    if (limited(`gear:${ip}`, 120, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!STRUCT_ENABLED || !NOTION_API_KEY) return sendError(res, 'STRUCT_DISABLED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    try {
      if (req.method === 'GET' && url.pathname === '/api/gear/init') {
        const [catalog, cal] = await Promise.all([gear.getCatalog(), getEvents(test)]);
        const from = new Date(Date.now() + KST_OFFSET_MS - 7 * 864e5).toISOString().slice(0, 10);
        const events = cal.events.filter((e) => e.endDate >= from)
          .map((e) => ({ id: gear.normId(e.id), title: e.title, startDate: e.startDate, endDate: e.endDate, category: e.category && e.category.name }));
        return sendJson(res, 200, { catalog, events, stockAll: STOCK_ALL, copyAll: COPY_ALL, vstockAll: VSTOCK_ALL, vcopyAll: VCOPY_ALL, csearchAll: CSEARCH_ALL, bigAll: BIG_ALL, clipAll: CLIP_ALL });
      }
      if (req.method === 'GET' && url.pathname === '/api/gear/sources') {
        // 검색형: q 없으면 최근 10개, q 있으면 행사명 검색(기간 상관없이, 최대 30개)
        const screen = url.searchParams.get('screen') === '영상' ? '영상' : '음향';
        if (!url.searchParams.has('q')) {   // 예전 방식: 달력 범위(지난달~다음 달) 안에서 반출목록이 적힌 일정 전부
          const [all, cal] = await Promise.all([gear.sourceCounts(), getEvents(test)]);
          const counts = all[screen];
          const list = cal.events.filter((e) => counts[gear.normId(e.id)])
            .map((e) => ({ id: gear.normId(e.id), title: e.title, date: e.startDate, startDate: e.startDate, endDate: e.endDate, count: counts[gear.normId(e.id)] }))
            .sort((a, b) => b.startDate.localeCompare(a.startDate));
          return sendJson(res, 200, { events: list });
        }
        const q = String(url.searchParams.get('q') || '').trim().slice(0, 40);
        const list = await gear.searchSources(screen, q, q ? 30 : 10);
        return sendJson(res, 200, { events: list, q });
      }
      if (req.method === 'GET' && url.pathname === '/api/gear/staff') {
        return sendJson(res, 200, { names: AUTHORS });
      }
      // 재고 근거 보기 (읽기만): 반출 품목마다 보유 수량과 어느 재고표 줄에서 왔는지
      if (req.method === 'GET' && url.pathname === '/api/gear/stock-detail') {
        const catalog = await gear.getCatalog();
        const items = await stock.limits(catalog, true);
        return sendJson(res, 200, { catalog: catalog.map((g) => ({ id: g.id, cat: g.cat, name: g.name, ...(items[g.id] || {}) })) });
      }
      const eventId = gear.normId(url.searchParams.get('event'));
      if (!gear.isId(eventId)) return sendError(res, 'BAD_REQUEST');
      if (req.method === 'GET' && url.pathname === '/api/gear') {
        return sendJson(res, 200, { rows: await gear.listRows(eventId) });
      }
      if (req.method === 'GET' && url.pathname === '/api/gear/stock') {
        const cal = await getEvents(test);
        const ev = cal.events.find((e) => gear.normId(e.id) === eventId);
        if (!ev) return sendError(res, 'BAD_REQUEST');
        return sendJson(res, 200, await stockState(ev, cal));
      }
      if (req.method === 'POST' && url.pathname === '/api/gear/notify') {
        const body = await readJson(req);
        const screen = body && body.screen === '영상' ? '영상' : '음향';
        const name = String((body && body.name) || '').trim().slice(0, 30);
        if (!AUTHORS.includes(name)) return sendError(res, 'BAD_REQUEST');
        const cal = await getEvents(test);
        const ev = cal.events.find((e) => gear.normId(e.id) === eventId);
        if (!ev) return sendError(res, 'BAD_REQUEST');
        await notifyGear(ev, screen, name, Math.max(0, Math.min(999, Number(body.count) || 0)), test || body.test === true, NOTIFY_HIDE_ALL);   // 테스트 DB 일정은 본인에게만
        console.log(`반출목록 알림: ${ev.title} (${screen}) by ${name}`);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/gear/reset') {
        const body = await readJson(req, 64 * 1024);
        const n = await gear.resetEvent(eventId, Array.isArray(body.pids) ? body.pids.slice(0, 500) : []);
        console.log(`반출장비 초기화: ${eventId} (${n}줄)`);
        return sendJson(res, 200, { ok: true, removed: n });
      }
      // 여러 줄 한 번에 저장 (붙여넣기·불러오기): 재고 확인 1번 + 3줄씩 동시에 저장
      if (req.method === 'POST' && url.pathname === '/api/gear/bulk') {
        const cal = await getEvents(test);
        const ev = cal.events.find((e) => gear.normId(e.id) === eventId);
        if (!ev) return sendError(res, 'BAD_REQUEST');
        const body = (await readJson(req, 256 * 1024)) || {};
        const screen = body.screen === '영상' ? '영상' : '음향';
        const list = (Array.isArray(body.rows) ? body.rows.slice(0, 300) : []).map((r) => ({ ...r, screen, pid: undefined }));
        const title = `${ev.startDate} ${ev.title}`;
        const stockOn = (screen === '영상' ? VSTOCK_ALL : STOCK_ALL) || body.stock === true;
        const replace = body.replace === true;   // 붙여넣기·불러오기: 이 화면의 기존 목록을 지우고 통째로 바꿈
        const cut = [];
        const run = async () => {
          if (stockOn) {
            let st = null;
            try { st = await stockState(ev, cal); } catch (e) { console.error('재고 확인 실패(제한 없이 저장):', e.code || e.message); }
            if (st) {
              const own = (await gear.listRows(eventId)).filter((r) => r.gear && st.items[r.gear]);
              const batchGears = new Set(list.map((r) => r.gear && gear.normId(r.gear)).filter(Boolean));
              const base = {};   // 이 일정의 다른 줄(이번에 안 건드리는 줄)이 쓰는 수량 — 통째로 바꾸기면 이 화면의 기존 줄은 지워지므로 뺌
              for (const r of own) if (!batchGears.has(r.gear) && !(replace && (r.screen || '음향') === screen)) { const k = st.items[r.gear].key; (base[k] ||= { q: 0, b: 0 }); base[k].q += r.qty || 0; base[k].b += r.box || 0; }
              const added = {};
              for (const r of list) {
                const gid = r.gear ? gear.normId(r.gear) : '';
                const it = gid && st.items[gid];
                if (!it) continue;
                const u = st.used[it.key] || { qty: 0, box: 0 };
                const b0 = base[it.key] || { q: 0, b: 0 }, a0 = (added[it.key] ||= { q: 0, b: 0 });
                const before = own.find((x) => x.gear === gid && x.screen === screen) || { qty: 0, box: 0 };
                const avail = Math.max(0, it.stock - u.qty - b0.q - a0.q);
                // 재고가 모자라면 수량을 줄이지 않고 그 품목을 통째로 뺌 (사용자가 고른 수량이 아니므로)
                const qty = Math.max(0, Math.round(Number(r.qty) || 0));
                if (qty > avail && qty > (before.qty || 0)) { r._skip = true; cut.push({ gear: gid, kind: 'qty', from: qty, to: avail }); continue; }
                const bAvail = typeof it.box === 'number' ? Math.max(0, it.box - (u.box || 0) - b0.b - a0.b) : Infinity;
                const bx = Math.max(0, Math.round(Number(r.box) || 0));
                if (bx > bAvail && bx > (before.box || 0)) { r._skip = true; cut.push({ gear: gid, kind: 'box', from: bx, to: bAvail }); continue; }
                r.qty = qty; a0.q += qty;
                if (typeof it.box === 'number') { r.box = bx; a0.b += bx; }
              }
            }
          }
          const keep = list.filter((r) => !r._skip);
          const saved = await gear.saveMany(eventId, keep, title, replace ? { screen } : null);
          let j = 0;
          return list.map((r) => (r._skip ? { ok: true, skipped: true } : saved[j++]));
        };
        const results = stockOn ? await withStockLock(run) : await run();
        console.log(`반출장비 한 번에 저장: ${ev.title} (${screen}) ${list.length}줄`);
        return sendJson(res, 200, { ok: true, results, cut });
      }
      if (req.method === 'POST' && url.pathname === '/api/gear') {
        const cal = await getEvents(test);
        const ev = cal.events.find((e) => gear.normId(e.id) === eventId);
        if (!ev) return sendError(res, 'BAD_REQUEST');
        const body = (await readJson(req)) || {};
        const save = () => gear.saveRow(eventId, body, `${ev.startDate} ${ev.title}`);
        const gid = body.gear ? gear.normId(body.gear) : '';
        const stockOn = gid && ((body.screen === '영상' ? VSTOCK_ALL : STOCK_ALL) || body.stock === true);
        if (!stockOn) return sendJson(res, 200, { ok: true, row: await save() });
        let over = null;
        const row = await withStockLock(async () => {
          let st;
          try { st = await stockState(ev, cal); }
          catch (e) { console.error('재고 확인 실패(제한 없이 저장):', e.code || e.message); return save(); }
          const it = st.items[gid];
          if (!it) return save();
          const qty = Math.max(0, Math.round(Number(body.qty) || 0));
          // 같은 일정 안에서 같은 재고를 쓰는 다른 줄 (예: PRX715를 메인·모니터에 나눠 적은 경우)
          const own = (await gear.listRows(eventId)).filter((r) => r.gear && st.items[r.gear]);
          const isSelf = (r) => r.gear === gid || (body.pid && r.pid === gear.normId(body.pid));
          const others = own.filter((r) => !isSelf(r) && st.items[r.gear].key === it.key);
          const mine = others.reduce((a, r) => a + (r.qty || 0), 0);
          const mineBox = others.reduce((a, r) => a + (r.box || 0), 0);
          const before = own.filter(isSelf).reduce((a, r) => Math.max(a, r.qty || 0), 0);
          const beforeBox = own.filter(isSelf).reduce((a, r) => Math.max(a, r.box || 0), 0);
          const u = st.used[it.key] || { qty: 0, box: 0, uses: [] };
          const avail = Math.max(0, it.stock - u.qty - mine);
          const box = Math.max(0, Math.round(Number(body.box) || 0));
          const boxAvail = typeof it.box === 'number' ? Math.max(0, it.box - u.box - mineBox) : Infinity;
          // 이미 적힌 수량을 줄이거나 그대로 두는 저장(챙김·NOTE)은 막지 않음
          if ((qty > avail && qty > before) || (box > boxAvail && box > beforeBox)) {
            over = { stock: it.stock, used: u.qty + mine, avail, uses: u.uses, mine };
            if (typeof it.box === 'number') Object.assign(over, { boxStock: it.box, boxUsed: u.box + mineBox, boxAvail, boxMine: mineBox });
            return null;
          }
          return save();
        });
        if (over) return sendError(res, 'STOCK_OVER', over);
        return sendJson(res, 200, { ok: true, row });
      }
      return sendError(res, 'NOT_FOUND');
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('Unexpected:', e);
      return sendError(res, code);
    }
  }

  // 구조물 체크 저장: { name, date: 'YYYY-MM-DD', checked: true|false }
  if (req.method === 'POST' && url.pathname === '/api/structure') {
    if (url.searchParams.get('test') === '1') return sendError(res, 'STRUCT_DISABLED');   // 테스트 화면에서는 구조물 기록을 남기지 않음
    if (limited(`struct:${ip}`, 30, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!STRUCT_ENABLED) return sendError(res, 'STRUCT_DISABLED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    const body = await readJson(req);
    const name = typeof body.name === 'string' ? body.name : '';
    const date = typeof body.date === 'string' ? body.date : '';
    if (typeof body.checked !== 'boolean' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(res, 'BAD_REQUEST');
    const month = date.slice(0, 7);
    if (!rosterMonthAllowed(month, Date.now())) return sendError(res, 'STRUCT_NOT_ALLOWED');
    try {
      const roster = await getRoster(month);
      if (!structAllowedFor(roster, name, date, Date.now())) return sendError(res, 'STRUCT_NOT_ALLOWED');
      await setStruct(name, date, body.checked);
      cacheStore.delete(`roster:${month}`);   // 다음 조회 때 바로 반영
      console.log(`구조물 ${body.checked ? '체크' : '해제'}: ${name} ${date}`);
      return sendJson(res, 200, { ok: true, name, date, checked: body.checked });
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('Unexpected:', e);
      return sendError(res, code);
    }
  }

  // ── 개인 근무일지 엑셀 받기: /api/worklog?month=2026-12&name=정명기 ──
  // 주소 끝에 파일 이름을 붙여 둠(/api/worklog/정명기_12월.xlsx) — 폰·엑셀 앱이 이 이름으로 저장하도록
  if (req.method === 'GET' && (url.pathname === '/api/worklog' || url.pathname.startsWith('/api/worklog/'))) {
    if (limited(`worklog:${ip}`, 20, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!NOTION_API_KEY) return sendError(res, 'NOT_CONFIGURED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    const month = String(url.searchParams.get('month') || '');
    const name = String(url.searchParams.get('name') || '').trim().slice(0, 20);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !name) return sendError(res, 'BAD_REQUEST');
    if (!rosterMonthAllowed(month, Date.now()) || !worklog.worklogMonthAllowed(month)) {
      return sendJson(res, 400, { error: `근무일지 엑셀은 ${worklog.WORKLOG_START_MONTH}부터 받을 수 있습니다.`, code: 'MONTH_OUT_OF_RANGE' });
    }
    try {
      const file = worklog.buildWorklog(await getRoster(month), name);
      if (!file) return sendJson(res, 404, { error: '근무배치표에 없는 이름입니다.', code: 'NOT_FOUND' });
      const fname = worklog.worklogFileName(month, name);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`,
        'Content-Length': file.length,
        'Cache-Control': 'no-store',
      });
      return res.end(file);
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('근무일지 엑셀 실패:', e);
      return sendError(res, code);
    }
  }

  const isEvents = url.pathname === '/api/events', isRoster = url.pathname === '/api/roster';
  if (req.method === 'GET' && (isEvents || isRoster)) {
    if (limited(`events:${ip}`, 60, 60 * 1000)) return sendError(res, 'TOO_MANY');
    if (!NOTION_API_KEY) return sendError(res, 'NOT_CONFIGURED');
    if (AUTH_ENABLED && !verifyToken(req)) return sendError(res, 'AUTH_REQUIRED');
    let key, load;
    const test = url.searchParams.get('test') === '1';
    if (isEvents) {
      key = `${test ? 't:' : ''}cal:${kstWindow().from}`; load = () => getEvents(test);
    } else {
      const month = String(url.searchParams.get('month') || '');
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return sendError(res, 'BAD_REQUEST');
      if (!rosterMonthAllowed(month, Date.now())) return sendJson(res, 400, { error: `근무배치표는 ${ROSTER_START_MONTH}부터 내년 12월까지 볼 수 있습니다.`, code: 'MONTH_OUT_OF_RANGE' });
      key = `${test ? 't:' : ''}roster:${month}`; load = () => getRoster(month, test);
    }
    try {
      return sendJson(res, 200, await load());
    } catch (e) {
      const code = e instanceof AppError ? e.code : 'NOTION_ERROR';
      if (!(e instanceof AppError)) console.error('Unexpected:', e);
      // Notion 장애 때는 직전 데이터를 "이전 데이터" 표시와 함께 제공 (화면이 비지 않도록)
      const stale = staleFor(key);
      if (stale) return sendJson(res, 200, { ...stale, stale: true, warning: code, warningMessage: (ERRORS[code] || ERRORS.NOTION_ERROR)[1] });
      return sendError(res, code);
    }
  }
  return sendError(res, 'NOT_FOUND');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) sendError(res, e instanceof AppError ? e.code : 'NOTION_ERROR');
    else res.end();
  });
});
// ── 서버 깨워 두기 (Render 무료 요금제는 15분 동안 접속이 없으면 잠듦) ─────
// 10분마다 자기 공개 주소(/healthz)를 한 번 불러서 잠들지 않게 합니다. KEEP_AWAKE=0 이면 끔.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '';
if (SELF_URL && process.env.KEEP_AWAKE !== '0') {
  setInterval(() => {
    fetch(`${SELF_URL.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(20 * 1000) })
      .catch((e) => console.warn('깨우기 실패:', e.message));
  }, 10 * 60 * 1000).unref();
}

server.listen(PORT, () => {
  console.log(`Yeollin calendar v2 running on :${PORT}`);
  if (!NOTION_API_KEY) console.warn('⚠ NOTION_API_KEY 환경변수가 없습니다.');
  console.log(AUTH_ENABLED ? '암호 사용: 켜짐' : '암호 사용: 꺼짐 (누구나 보기 가능)');
});

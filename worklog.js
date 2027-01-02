'use strict';
/*
 * 개인 근무일지 엑셀 (근무배치표 → 명기님 양식 「열린기획 근무일지」)
 * 근무배치표(buildRoster 결과)에서 한 직원의 한 달을 꺼내 worklog-template.xlsx 에 채워 돌려줍니다.
 *  - 근무내용(C열): 그날 일정 제목들(뒤에 붙은 근무 인원 이름은 지움)을 " / "로 이음. 휴무면 「휴무」(빨간 글자·왼쪽 정렬). 아직 아무것도 없는 날(앞으로 날짜)은 빈칸
 *  - 구조물(A열): 근무배치표 「구조물 체크」 기록이 있는 날 1
 *  - 날짜·출근·퇴근·총시간·합계는 양식의 수식 그대로 (휴무면 00:00, 근무면 10:00~18:00)
 * 폰 미리보기(아이폰 파일 보기 등)는 수식을 다시 계산하지 않아서, 수식 결과값도 함께 넣어 둡니다.
 * 바깥 패키지 없이 Node 기본 기능(zlib)만으로 xlsx(zip)를 읽고 씁니다.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { STAFF } = require('./roster');

const WORKLOG_START_MONTH = '2026-12';   // 이 달부터 엑셀 받기 가능 (명기님 결정: 이번 달부터)
const TEMPLATE = fs.readFileSync(path.join(__dirname, 'worklog-template.xlsx'));
const FIRST_ROW = 6;                       // 1일 = 6행, 31일 = 36행
const T_IN = 10 / 24, T_OUT = 18 / 24;     // 양식 기본 출근 10:00 · 퇴근 18:00

// ── zip 읽기/쓰기 (xlsx 한 개용, 최소 기능) ──
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('양식 파일(zip)을 읽지 못했습니다.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.slice(start, start + csize);
    files.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw) });
    p += 46 + nlen + elen + clen;
  }
  return files;
}

function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const comp = zlib.deflateRawSync(f.data);
    const crc = crc32(f.data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(0, 10); h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(f.data.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(f.data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(h, name, comp); centrals.push(c, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ── 시트 칸 고치기 ──
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const excelSerial = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5); };

function cellRe(ref) { return new RegExp(`<c r="${ref}"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`); }
function styleOf(attrs) { const m = /\ss="(\d+)"/.exec(attrs || ''); return m ? ` s="${m[1]}"` : ''; }
// 값 칸: 숫자 / 글자 / 빈칸
function setValue(xml, ref, value, style = null) {
  return xml.replace(cellRe(ref), (_, attrs) => {
    const s = style ? ` s="${style}"` : styleOf(attrs);
    if (value == null || value === '') return `<c r="${ref}"${s}/>`;
    if (typeof value === 'number') return `<c r="${ref}"${s}><v>${value}</v></c>`;
    return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
  });
}
// 수식 칸: 수식은 그대로 두고 계산 결과만 넣음 (빈 글자 결과는 t="str")
function setResult(xml, ref, value) {
  return xml.replace(cellRe(ref), (whole, attrs, inner) => {
    const f = /<f[\s\S]*?(?:\/>|<\/f>)/.exec(inner || '');
    if (!f) return whole;
    const s = styleOf(attrs);
    if (typeof value === 'number') return `<c r="${ref}"${s}>${f[0]}<v>${value}</v></c>`;
    return `<c r="${ref}"${s} t="str">${f[0]}<v>${esc(value || '')}</v></c>`;
  });
}
function setRowHeight(xml, r, ht) {
  return xml.replace(new RegExp(`<row r="${r}"([^>]*)>`), (_, attrs) => {
    const a = attrs.replace(/\sht="[^"]*"/, '').replace(/\scustomHeight="[^"]*"/, '');
    return `<row r="${r}"${a} ht="${ht}" customHeight="1">`;
  });
}

// ── 일정 제목에서 근무 인원 이름 지우기 (명기님 요청: 행사명만 적기) ──
// 예) 「프린지2026 명기인기덕수상연」→「프린지2026」, 「KBS열린마당양실장인기」→「KBS열린마당」,
//     「통일학교 한마당 영범 세팅덕수 광헌」→「통일학교 한마당 세팅」
// 직원 이름·별칭(roster.js STAFF) + 아래 말. 제목 끝에 붙은 이름과, 이름만으로 된 낱말을 지움
// 외부 사람(「○○감독」「○○외주」「외주○○」)도 행사명 뒤에 붙어 있으면 지움 (명기님: 행사 이름만 남기기)
const EXTRA_WORDS = ['전직원', '알바', '준하', '보람', '님'];
const NAME_WORDS = [...new Set([...STAFF.flatMap((x) => x.aliases), ...EXTRA_WORDS])].sort((a, b) => b.length - a.length);
const PUNCT = /[\s,.·/()\[\]\-+&~]+/g;
function isNameWord(w) {
  let r = w.replace(PUNCT, '');
  if (!r) return false;
  for (const n of NAME_WORDS) r = r.split(n).join('');
  return !r.replace(/\d*명/g, '').length;   // 「알바2명」 같은 것도 이름 낱말로 봄
}
// 외부 사람(외주·감독) 표시: 「보람감독」「유정외주」「외주세창」 같은 낱말·제목 끝부분
const OUTSIDE_WORD = /(감독|외주)/;
const OUTSIDE_TAIL = /(\s+\S{1,4}감독|\s+\S{0,4}외주\S{0,4}|외주\S{0,4})$/;
function cleanTitle(title) {
  const orig = String(title || '').trim();
  const namesRe = new RegExp(`^(?:${NAME_WORDS.join('|')})+(?=\\d)`);   // 「준용9시반」→「9시반」
  let t = orig.split(/\s+/).filter((w, i) => !isNameWord(w) && !(i > 0 && OUTSIDE_WORD.test(w) && w.length <= 6))
    .map((w) => w.replace(namesRe, '')).join(' ');
  for (let guard = 0; guard < 30; guard++) {
    const before = t;
    t = t.replace(/[\s,.·/()\[\]\-+&~]+$/, '');
    const o = OUTSIDE_TAIL.exec(t);
    if (o && t.length - o[0].length >= 2) t = t.slice(0, -o[0].length);
    for (const n of NAME_WORDS) {
      if (t.endsWith(n) && t.length - n.length >= 2) { t = t.slice(0, -n.length); break; }
    }
    if (t === before) break;
  }
  t = t.trim();
  // 끝 정리하다 지워진 닫는 괄호 되살리기 「청계천의 빛(LED설치」→「청계천의 빛(LED설치)」
  if ((t.match(/\(/g) || []).length > (t.match(/\)/g) || []).length) t += ')';
  return t || orig;
}

// 한 직원의 한 달 기록 → [{date, text, off, struct}]
function personDays(roster, name) {
  const s = roster.staff.find((x) => x.name === name);
  if (!s) return null;
  const sd = new Set(s.structDays || []);
  return roster.days.map((d) => {
    const c = s.cells[d];
    const titles = c ? [...new Set(c.work.map((w) => cleanTitle(w.title)).filter(Boolean))] : [];
    const off = !!(c && c.off) && !titles.length;
    return { date: d, text: titles.length ? titles.join(' / ') : off ? '휴무' : '', off, struct: sd.has(d) };
  });
}

function buildWorklog(roster, name) {
  const days = personDays(roster, name);
  if (!days) return null;
  const files = unzip(TEMPLATE);
  const sheet = files.find((f) => f.name === 'xl/worksheets/sheet1.xml');
  let xml = sheet.data.toString('utf8');

  const first = excelSerial(roster.days[0]);
  xml = setValue(xml, 'C3', first);
  xml = setValue(xml, 'C4', name);

  // 휴무 칸 모양(빨간 글자·왼쪽 정렬): 양식의 숨은 I6 칸 모양을 가져다 씀
  const offStyle = (/<c r="I6"[^>]*?\ss="(\d+)"/.exec(xml) || [])[1];

  let structSum = 0, offCount = 0;
  for (let i = 0; i < 31; i++) {
    const r = FIRST_ROW + i, d = days[i];
    const isOff = d ? /휴무|휴가/.test(d.text) : false;
    if (d && d.struct) structSum++;
    if (isOff) offCount++;
    xml = setValue(xml, `A${r}`, d && d.struct ? 1 : null);
    xml = setValue(xml, `C${r}`, d ? d.text : null, isOff ? offStyle : null);
    xml = setResult(xml, `B${r}`, d ? first + i : '');
    xml = setResult(xml, `D${r}`, !d ? '' : isOff ? 0 : T_IN);
    xml = setResult(xml, `E${r}`, !d ? '' : isOff ? 0 : T_OUT);
    xml = setResult(xml, `F${r}`, !d || isOff ? 0 : T_OUT - T_IN);
    // 일정이 여러 개라 글이 길면 줄을 높여 두 줄·세 줄로 보이게
    const len = d ? d.text.length : 0;
    xml = setRowHeight(xml, r, len > 34 ? 45 : len > 16 ? 30 : 18.75);
  }
  xml = setResult(xml, 'A37', structSum);
  xml = setResult(xml, 'B37', days.length - offCount);
  xml = setResult(xml, 'D37', offCount);
  sheet.data = Buffer.from(xml, 'utf8');
  return zip(files);
}

function worklogMonthAllowed(month) {
  const idx = (m) => { const [y, mm] = m.split('-').map(Number); return y * 12 + mm - 1; };
  return idx(month) >= idx(WORKLOG_START_MONTH);
}
const worklogFileName = (month, name) => `${month.slice(0, 4)}년${Number(month.slice(5))}월_근무일지_${name}.xlsx`;

module.exports = { cleanTitle, buildWorklog, worklogMonthAllowed, worklogFileName, WORKLOG_START_MONTH, personDays };

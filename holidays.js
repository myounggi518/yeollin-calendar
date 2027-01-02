// 대한민국 공휴일 자동 받기 — 공공데이터(관보) 기반 공개 자료 @hyunbinseo/holidays-kr 의 최신판을 하루 한 번 받아 둡니다.
// 새해 자료가 올라오면 열린앱 달력에 저절로 나타납니다. 받기 실패하면 앱 안에 적어 둔 자료(2018~2027년)를 그대로 씁니다.
'use strict';
const BASE = 'https://cdn.jsdelivr.net/npm/@hyunbinseo/holidays-kr/dist/';
let cache = { at: 0, data: null, busy: null };

async function get(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'yeollin-calendar' } });
  if (!r.ok) throw new Error(`${url} ${r.status}`);
  return r.text();
}
async function build() {
  const all = await get(BASE + 'all.js');
  const files = [...all.matchAll(/from\s+"\.\/([\w-]+\.js)"/g)].map((m) => m[1]).filter((f) => /^\d{4}-/.test(f));
  if (!files.length) throw new Error('공휴일 파일 목록 없음');
  const out = {};
  for (const f of files) {
    const t = await get(BASE + f);
    for (const m of t.matchAll(/"(\d{4}-\d{2}-\d{2})"\s*:\s*\[([^\]]*)\]/g)) {
      const names = [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1]).filter(Boolean);
      if (names.length) out[m[1]] = names.join('|');
    }
  }
  if (Object.keys(out).length < 50) throw new Error('공휴일 자료가 너무 적음');
  return out;
}
function refresh() {
  if (cache.busy) return cache.busy;
  cache.busy = build().then((d) => { cache = { at: Date.now(), data: d, busy: null }; console.log(`🎌 공휴일 ${Object.keys(d).length}일 받음`); })
    .catch((e) => { cache.busy = null; cache.at = Date.now() - 23 * 3600 * 1000; console.error('🎌 공휴일 받기 실패:', e.message); });
  return cache.busy;
}
module.exports = function holidays({ sendJson }) {
  if (process.env.HOLIDAYS !== 'off') { setTimeout(refresh, 5000).unref?.(); setInterval(() => { if (Date.now() - cache.at > 24 * 3600 * 1000) refresh(); }, 3600 * 1000).unref?.(); }
  return async function handle(req, res) {
    if (!cache.data) await Promise.race([refresh(), new Promise((r) => setTimeout(r, 4000))]);
    res.setHeader('Cache-Control', 'public, max-age=21600');
    return sendJson(res, 200, { at: cache.at, holidays: cache.data || {} });
  };
};

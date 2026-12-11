// 구글 캘린더 iCal 비밀 주소를 읽어 웹앱에 일정 목록을 돌려주는 함수.
// - 비밀 주소는 Supabase secrets(ICAL_FEEDS)에만 있어요. 브라우저에는 절대 내려가지 않아요.
// - 로그인한 사용자 중 FEED_EMAILS에 적힌 이메일만 쓸 수 있어요.
// - 피드마다 only를 적으면 제목 괄호 속 담당자 목록에 그 이니셜이 있는 일정만 보내요. 예: (B,I) (I,N+M,A)
//
// ICAL_FEEDS 예시 (JSON 한 줄):
// [{"name":"이안 업무관리","url":"https://calendar.google.com/calendar/ical/.../basic.ics"},
//  {"name":"REALWORK_강의/플젝","url":"https://.../basic.ics","only":"I"}]
import { createClient } from 'npm:@supabase/supabase-js@2';

// ---------- iCal 파서 ----------
// 구글 캘린더 iCal(.ics) 파서: 반복 일정(RRULE·EXDATE·수정된 회차)까지 펼쳐서
// 구글 캘린더 API와 같은 모양({ id, summary, start:{date|dateTime}, end })으로 돌려줘요.
// 시각은 모두 OUT_TZ(Asia/Seoul) 기준 'YYYY-MM-DDTHH:MM:00+09:00' 형태로 바꿔요.
import * as rr from 'npm:rrule@2.8.1';
// rrule은 환경에 따라 CommonJS로 불려서, 이름 있는 내보내기와 default 둘 다 받아 둬요
// deno-lint-ignore no-explicit-any
const RRule = ((rr as any).RRule ?? (rr as any).default?.RRule) as typeof import('npm:rrule@2.8.1').RRule;

export const OUT_TZ = 'Asia/Seoul';
const DAY = 864e5;
const pad = (n: number) => String(n).padStart(2, '0');

type Prop = { name: string; params: Record<string, string>; value: string };
type When = { allDay: boolean; tz: string; wall: number }; // wall: 그 시간대의 벽시계 시각을 UTC 숫자로 담은 값
export type FeedEvent = {
  id: string; summary: string; location: string; description: string; htmlLink: string; cal: string;
  start: { date?: string; dateTime?: string }; end: { date?: string; dateTime?: string };
};

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}
function parseLine(line: string): Prop | null {
  // 값 안의 ':'는 그대로 두고, 따옴표 안이 아닌 첫 ':'에서 나눠요
  let q = false, i = 0;
  for (; i < line.length; i++) { const c = line[i]; if (c === '"') q = !q; else if (c === ':' && !q) break; }
  if (i >= line.length) return null;
  const head = line.slice(0, i), value = line.slice(i + 1);
  const parts = head.split(';');
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) { const k = p.indexOf('='); if (k > 0) params[p.slice(0, k).toUpperCase()] = p.slice(k + 1).replace(/^"|"$/g, ''); }
  return { name: parts[0].toUpperCase(), params, value };
}
const unescapeText = (s: string) => s.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

// 시간대 tz의 instant(UTC ms) 시점 오프셋(분)
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function tzOffsetMin(tz: string, instant: number): number {
  if (tz === 'UTC') return 0;
  let f = fmtCache.get(tz);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    catch { f = new Intl.DateTimeFormat('en-US', { timeZone: OUT_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    fmtCache.set(tz, f);
  }
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(instant))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return Math.round((Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute, o.second) - Math.floor(instant / 1000) * 1000) / 6e4);
}
const wallToUtc = (wall: number, tz: string) => { let u = wall - tzOffsetMin(tz, wall) * 6e4; u = wall - tzOffsetMin(tz, u) * 6e4; return u; };
const utcToOut = (utc: number) => utc + tzOffsetMin(OUT_TZ, utc) * 6e4;

function parseWhen(p: Prop | undefined, calTz: string): When | null {
  if (!p) return null;
  const v = p.value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (!h || p.params.VALUE === 'DATE') return { allDay: true, tz: calTz, wall: Date.UTC(+y, +mo - 1, +d) };
  return { allDay: false, tz: z ? 'UTC' : (p.params.TZID || calTz), wall: Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0)) };
}
function parseMulti(props: Prop[], calTz: string): When[] {
  const out: When[] = [];
  for (const p of props) for (const part of p.value.split(',')) { const w = parseWhen({ ...p, value: part }, calTz); if (w) out.push(w); }
  return out;
}
// 같은 회차인지 비교할 열쇠: 실제 순간(UTC). 종일은 날짜만.
const whenKey = (w: When) => w.allDay ? 'D' + new Date(w.wall).toISOString().slice(0, 10) : 'T' + wallToUtc(w.wall, w.tz);

function outStart(w: When) {
  if (w.allDay) return { date: new Date(w.wall).toISOString().slice(0, 10) };
  const o = new Date(utcToOut(wallToUtc(w.wall, w.tz)));
  const off = tzOffsetMin(OUT_TZ, wallToUtc(w.wall, w.tz)), sign = off >= 0 ? '+' : '-', a = Math.abs(off);
  return { dateTime: `${o.toISOString().slice(0, 16)}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}` };
}
// 범위 비교용: 결과 시간대 기준 날짜(YYYY-MM-DD)
const outDate = (w: When) => w.allDay ? new Date(w.wall).toISOString().slice(0, 10) : new Date(utcToOut(wallToUtc(w.wall, w.tz))).toISOString().slice(0, 10);

type VEvent = { props: Map<string, Prop[]> };
const first = (e: VEvent, n: string) => e.props.get(n)?.[0];

export function parseIcs(text: string, calName: string, rangeStart: string, rangeEnd: string): FeedEvent[] {
  // rangeStart 이상, rangeEnd 미만(날짜 문자열)과 겹치는 회차만 돌려줘요
  const lines = unfold(text);
  let calTz = OUT_TZ;
  const events: VEvent[] = [];
  let cur: VEvent | null = null, depth = 0;
  for (const raw of lines) {
    if (!raw) continue;
    if (raw === 'BEGIN:VEVENT') { cur = { props: new Map() }; depth = 0; continue; }
    if (raw === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    const p = parseLine(raw); if (!p) continue;
    if (!cur) { if (p.name === 'X-WR-TIMEZONE' && p.value.trim()) calTz = p.value.trim(); continue; }
    if (p.name === 'BEGIN') { depth++; continue; }           // VALARM 같은 하위 블록은 건너뛰어요
    if (p.name === 'END') { depth--; continue; }
    if (depth > 0) continue;
    const list = cur.props.get(p.name) || []; list.push(p); cur.props.set(p.name, list);
  }

  const rs = Date.UTC(+rangeStart.slice(0, 4), +rangeStart.slice(5, 7) - 1, +rangeStart.slice(8, 10));
  const re = Date.UTC(+rangeEnd.slice(0, 4), +rangeEnd.slice(5, 7) - 1, +rangeEnd.slice(8, 10));

  // 수정된 회차(RECURRENCE-ID) 모으기
  const overrides = new Map<string, Map<string, VEvent>>();
  const masters: VEvent[] = [];
  for (const e of events) {
    const rid = parseWhen(first(e, 'RECURRENCE-ID'), calTz);
    const uid = first(e, 'UID')?.value || '';
    if (rid) { const m = overrides.get(uid) || new Map(); m.set(whenKey(rid), e); overrides.set(uid, m); }
    else masters.push(e);
  }

  const out: FeedEvent[] = [];
  const emit = (e: VEvent, s: When, durMs: number, idSuffix: string) => {
    if ((first(e, 'STATUS')?.value || '').toUpperCase() === 'CANCELLED') return;
    const endWall = s.wall + durMs;
    const eW: When = { ...s, wall: endWall };
    const sd = outDate(s);
    // 끝 날짜: 종일은 '다음 날 0시'가 끝이라 그 전날까지, 시각 일정은 끝 시각의 날짜
    const ed = s.allDay ? new Date(Math.max(endWall - DAY, s.wall)).toISOString().slice(0, 10) : outDate(eW);
    const rsD = new Date(rs).toISOString().slice(0, 10), reD = new Date(re).toISOString().slice(0, 10);
    if (ed < rsD || sd >= reD) return;
    const uid = first(e, 'UID')?.value || String(out.length);
    out.push({
      id: (uid.replace(/@google\.com$/, '') + idSuffix).replace(/[^A-Za-z0-9_\-.]/g, '_'),
      summary: unescapeText(first(e, 'SUMMARY')?.value || ''),
      location: unescapeText(first(e, 'LOCATION')?.value || ''),
      description: unescapeText(first(e, 'DESCRIPTION')?.value || ''),
      htmlLink: '', cal: calName,
      start: outStart(s), end: outStart(eW),
    });
  };
  const durationOf = (e: VEvent, s: When): number => {
    const en = parseWhen(first(e, 'DTEND'), calTz);
    if (en) return s.allDay || en.allDay ? en.wall - s.wall : wallToUtc(en.wall, en.tz) - wallToUtc(s.wall, s.tz);
    const d = first(e, 'DURATION')?.value.match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
    if (d) return (+(d[1] || 0) * 7 + +(d[2] || 0)) * DAY + (+(d[3] || 0) * 3600 + +(d[4] || 0) * 60 + +(d[5] || 0)) * 1000;
    return s.allDay ? DAY : 0;
  };

  for (const e of masters) {
    const s = parseWhen(first(e, 'DTSTART'), calTz); if (!s) continue;
    const dur = durationOf(e, s);
    const uid = first(e, 'UID')?.value || '';
    const ov = overrides.get(uid);
    const rr = first(e, 'RRULE')?.value;
    if (!rr) { emit(e, s, dur, ''); continue; }

    const ex = new Set(parseMulti(e.props.get('EXDATE') || [], calTz).map(whenKey));
    // RRULE은 그 일정 시간대의 '벽시계 시각'으로 펼쳐요 (서머타임이 있어도 같은 시각 유지)
    const parts: Record<string, string> = {};
    for (const kv of rr.split(';')) { const i = kv.indexOf('='); if (i > 0) parts[kv.slice(0, i).toUpperCase()] = kv.slice(i + 1); }
    let untilWall: number | null = null;
    if (parts.UNTIL) {
      const u = parseWhen({ name: 'UNTIL', params: {}, value: parts.UNTIL }, calTz);
      // UNTIL이 UTC(…Z)면 일정 시간대의 벽시계 시각으로 바꿔서 비교해요
      if (u) untilWall = u.allDay ? u.wall + DAY - 1000
        : u.tz === 'UTC' ? u.wall + tzOffsetMin(s.allDay ? calTz : s.tz, u.wall) * 6e4
        : u.wall;
      delete parts.UNTIL;
    }
    let opts;
    try { opts = RRule.parseString(Object.entries(parts).map(([k, v]) => `${k}=${v}`).join(';')); } catch { emit(e, s, dur, ''); continue; }
    const rule = new RRule({ ...opts, dtstart: new Date(s.wall), until: untilWall != null ? new Date(untilWall) : null, tzid: null });
    // 펼칠 범위: 시간대 차이와 일정 길이를 넉넉히 감안
    const from = new Date(rs - dur - 2 * DAY), to = new Date(re + 2 * DAY);
    const occ = rule.between(from, to, true);
    for (const d of occ) {
      const w: When = { ...s, wall: d.getTime() };
      const k = whenKey(w);
      if (ex.has(k)) continue;
      const suffix = '_' + new Date(w.wall).toISOString().replace(/[-:]/g, '').slice(0, s.allDay ? 8 : 15);
      const o = ov?.get(k);
      if (o) { ov!.delete(k); const os = parseWhen(first(o, 'DTSTART'), calTz); if (os) emit(o, os, durationOf(o, os), suffix); continue; }
      emit(e, w, dur, suffix);
    }
    // 원래 범위 밖에서 범위 안으로 옮겨진 회차
    if (ov) for (const [k, o] of ov) {
      const os = parseWhen(first(o, 'DTSTART'), calTz);
      if (os) emit(o, os, durationOf(o, os), '_' + k.replace(/\D/g, ''));
    }
  }
  return out;
}

// 제목 괄호 안 담당자 목록에 who(예: 'I')가 따로 있는지: (B,I) (I,N+M,A) (Kz,I+) (예정B,Ju,I,N)
export function hasPerson(summary: string, who: string): boolean {
  const groups = summary.match(/[(\[（［]([^)\]）］]*)[)\]）］]/g) || [];
  return groups.some((g) => g.slice(1, -1).split(/[,，+\/·&\s]+/).map((t) => t.replace(/^예정/, '').trim()).includes(who));
}

// ---------- 요청 처리 ----------

type Feed = { name: string; url: string; only?: string };
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });

// 피드 이름으로 만든 짧은 열쇠: 피드 순서를 바꿔도 일정 id(알림 끄기·회의록 연결)가 유지돼요
const tag = (name: string) => { let h = 5381; for (const ch of name) h = ((h * 33) ^ ch.codePointAt(0)!) >>> 0; return h.toString(36).slice(0, 5); };

const CACHE_MS = 3 * 60e3;
const cache = new Map<string, { at: number; text: string }>();
async function getIcs(url: string): Promise<string> {
  const c = cache.get(url);
  if (c && Date.now() - c.at < CACHE_MS) return c.text;
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 'Accept': 'text/calendar,text/plain,*/*' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const text = await r.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('not ics: ' + r.url.slice(0, 60) + ' | ' + r.status + ' ' + (text.match(/<title>([^<]*)/i)?.[1] || '') + ' | ' + text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300));
  cache.set(url, { at: Date.now(), text });
  return text;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);

  const body = await req.json().catch(() => ({}));

  // 누가 부르는지 확인: 웹앱(로그인 토큰) 또는 서버 알림 함수(push-reminders, CRON_SECRET + uid)
  let email = '';
  const cron = Deno.env.get('CRON_SECRET');
  if (cron && req.headers.get('x-cron-secret') === cron && body.uid) {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const { data } = await admin.auth.admin.getUserById(String(body.uid));
    email = (data?.user?.email || '').toLowerCase();
  } else {
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { auth: { persistSession: false } });
    const { data: u } = await sb.auth.getUser(token);
    email = (u?.user?.email || '').toLowerCase();
  }
  const allowed = (Deno.env.get('FEED_EMAILS') || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!email) return json({ error: 'login' }, 401);
  if (!allowed.includes(email)) return json({ error: 'not_allowed' }, 403);

  let feeds: Feed[] = [];
  try { feeds = JSON.parse(Deno.env.get('ICAL_FEEDS') || '[]'); } catch { return json({ error: 'bad_config' }, 500); }
  if (!feeds.length) return json({ error: 'no_feeds' }, 500);

  const re = /^\d{4}-\d{2}-\d{2}$/;
  const start = String(body.start || ''), end = String(body.end || '');
  if (!re.test(start) || !re.test(end) || end <= start || (Date.parse(end) - Date.parse(start)) > 120 * 864e5) return json({ error: 'range' }, 400);

  const events: FeedEvent[] = [], errors: string[] = [];
  await Promise.all(feeds.map(async (f) => {
    try {
      let list = parseIcs(await getIcs(f.url), f.name, start, end);
      if (f.only) list = list.filter((e) => hasPerson(e.summary, f.only!));
      events.push(...list.map((e) => ({ ...e, id: tag(f.name) + '_' + e.id })));
    } catch (err) {
      console.error('feed failed', f.name, String(err).slice(0, 200));
      errors.push(f.name);
    }
  }));
  events.sort((a, b) => (a.start.date || a.start.dateTime || '') < (b.start.date || b.start.dateTime || '') ? -1 : 1);
  return json({ calendars: feeds.map((f) => ({ name: f.name, only: f.only || '' })), events, errors });
});

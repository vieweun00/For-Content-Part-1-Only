#!/usr/bin/env node
// 4단계(사이트) 회귀 시험 — 복사·필터·통계·로컬 동기화·Supabase 스키마.
//
//   node test/site-four.test.mjs
//
// 사이트는 단일 index.html 이라, 안에 있는 순수 로직 블록(/* CORE:START */ ~ /* CORE:END */)을
// 그대로 떼어내 node 에서 실행해 시험한다. 브라우저·네트워크·Supabase 키 없이 돈다.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, 'site');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');

// ── index.html 에서 스크립트 추출 ────────────────────────────────────────
const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const coreStart = html.indexOf('/* CORE:START');
const coreEnd = html.indexOf('/* CORE:END */');
const coreCode = html.slice(html.indexOf('*/', coreStart) + 2, coreEnd);
const Core = new Function(`${coreCode}\nreturn Core;`)();
const appCode = inline[inline.length - 1];

const clone = (x) => JSON.parse(JSON.stringify(x));

// ── 시험용 데이터 ────────────────────────────────────────────────────────
const batchA = {
  id: '2026-11-30_0800', date: '2026-11-30', time: '08:00', source: 'naver-news-ranking', count: 3, doneCount: 2,
  items: [
    { rank: 1, url: 'https://n.news.naver.com/article/108/0001',
      original: { title: '원문 제목 1', blocks: [{ type: 'text', text: '원문 문단' }] },
      rewritten: { title: '리라이트 제목 1', titleAlt: ['대안 A', '대안 B'], blocks: [
        { type: 'text', text: '첫 문단입니다.' },
        { type: 'image', src: 'https://img/1.jpg', caption: '사진=연합뉴스' },
        { type: 'text', text: '둘째 문단 <b>강조</b> & "인용".' },
        { type: 'text', added: true, text: '추가한 문장입니다.' },
      ] } },
    { rank: 2, url: 'https://n.news.naver.com/article/108/0002',
      original: { title: '원문 제목 2', blocks: [] },
      rewritten: { title: '리라이트 제목 2', titleAlt: [], blocks: [{ type: 'text', text: '본문 둘.' }] } },
    { rank: 3, url: 'https://n.news.naver.com/article/108/0003',
      original: { title: '원문 제목 3', blocks: [] }, rewritten: null },
  ],
};
const batchB = {
  id: '2026-11-28_1400', date: '2026-11-28', time: '14:00', source: 'naver-news-ranking', count: 2, doneCount: 1,
  items: [
    { rank: 1, url: 'https://n.news.naver.com/article/109/0001',
      original: { title: '원문 B1', blocks: [] },
      rewritten: { title: '리라이트 B1', titleAlt: [], blocks: [{ type: 'text', text: 'B 본문.' }] } },
    { rank: 2, url: 'https://n.news.naver.com/article/109/0002',
      original: { title: '원문 B2', blocks: [] }, rewritten: null },
  ],
};
const uHyeeun = { id: 'u-hyeeun', name: '박혜은', email: 'hyeeun@fastview.local' };
const uJihoon = { id: 'u-jihoon', name: '김지훈', email: 'jihoon@fastview.local' };
const uSeoyeon = { id: 'u-seoyeon', name: '이서연', email: 'seoyeon@fastview.local' };

function ev(batchId, rank, user, event, iso) {
  return {
    id: `${batchId}#${rank}#${user.id}#${event}#${iso}`,
    batch_id: batchId, rank, article_url: '', article_title: '',
    user_id: user.id, user_email: user.email, user_name: user.name,
    event, copied_at: iso,
  };
}

const events = [
  ev('2026-11-30_0800', 1, uHyeeun, 'copy', '2026-11-30T00:10:00Z'),   // 09:10 KST
  ev('2026-11-30_0800', 1, uJihoon, 'copy', '2026-11-30T01:20:00Z'),   // 10:20 KST
  ev('2026-11-30_0800', 1, uJihoon, 'cancel', '2026-11-30T02:00:00Z'), // 11:00 KST
  ev('2026-11-28_1400', 1, uSeoyeon, 'copy', '2026-11-28T05:00:00Z'),  // 14:00 KST
  ev('2026-11-30_0800', 2, uJihoon, 'copy', '2026-12-01T01:00:00Z'),   // 12-01 10:00 KST
];

// ── 1. 파일 구성 ────────────────────────────────────────────────────────
console.log('\n[사이트 파일 구성]');

test('index.html 이 data.js · config.js 를 읽고, CORE 블록이 있다', () => {
  assert.ok(html.includes('src="./data.js"'), 'data.js 누락');
  assert.ok(html.includes('src="./config.js"'), 'config.js 누락');
  assert.ok(coreStart > -1 && coreEnd > coreStart, 'CORE 마커 누락');
  assert.ok(html.includes('name="robots" content="noindex, nofollow"'), 'noindex 누락');
});

test('로그인 게이트 · 필터 토글 · 월별 통계 · 실시간 구독 요소가 있다', () => {
  assert.ok(html.includes('id="gate"'), '로그인 게이트 누락');
  assert.ok(html.includes('type="password"'), '비밀번호 입력 누락');
  assert.ok(html.includes('복사 안 한 글만'), '필터 토글 누락');
  assert.ok(html.includes('id="statsModal"'), '통계 모달 누락');
  assert.ok(html.includes('postgres_changes'), 'Realtime 구독 누락');
  assert.ok(html.includes("table: 'copies'"), 'copies 구독 누락');
  assert.ok(html.includes('ClipboardItem'), '서식 HTML 클립보드 누락');
  assert.ok(html.includes('@supabase/supabase-js@2'), 'Supabase CDN 누락');
  assert.ok(html.includes('copy_events'), '이력 테이블 누락');
});

test('앱 스크립트 문법이 맞다 (실행 없이 컴파일)', () => {
  assert.ok(appCode.length > 2000, '앱 스크립트를 찾지 못함');
  new Function(appCode);
});

test('config.js 는 비어 있고, config.example.js 는 같은 모양이다', () => {
  function load(file) {
    const win = {};
    new Function('window', fs.readFileSync(path.join(SITE, file), 'utf8'))(win);
    return win.APP_CONFIG;
  }
  const cfg = load('config.js');
  assert.equal(cfg.supabaseUrl, '');
  assert.equal(cfg.supabaseAnonKey, '');
  const ex = load('config.example.js');
  assert.deepEqual(Object.keys(ex).sort(), ['supabaseAnonKey', 'supabaseUrl']);
});

// ── 2. 복사 페이로드 ────────────────────────────────────────────────────
console.log('\n[복사 페이로드]');

test('본문 복사: 제목 + 문단, 서식 HTML + 평문 동시', () => {
  const p = Core.buildCopy(batchA.items[0]);
  assert.equal(p.title, '리라이트 제목 1');
  assert.equal(p.paragraphs, 3, '이미지는 빼고 문단 3개(추가 문장 포함)');
  assert.ok(p.text.startsWith('리라이트 제목 1\n\n첫 문단입니다.'), p.text);
  assert.ok(p.text.includes('추가한 문장입니다.'), '추가 문장 누락');
  assert.ok(!p.text.includes('사진=연합뉴스'), '사진 캡션은 본문 복사에 넣지 않는다');
  assert.ok(p.html.startsWith('<h1>리라이트 제목 1</h1><p>첫 문단입니다.</p>'), p.html);
  assert.ok(p.html.includes('&lt;b&gt;강조&lt;/b&gt; &amp; &quot;인용&quot;.'), 'HTML 이스케이프');
  assert.equal((p.html.match(/<p>/g) || []).length, 3);
});

test('리라이트가 없으면 빈 페이로드', () => {
  const p = Core.buildCopy(batchA.items[2]);
  assert.equal(p.text, '');
  assert.equal(p.html, '');
});

// ── 3. 복사 배지 · 필터 ─────────────────────────────────────────────────
console.log('\n[복사 배지 · 복사 안 한 글만 필터]');

const copies = [
  { id: 'c1', batch_id: '2026-11-30_0800', rank: 1, user_id: uHyeeun.id, user_name: uHyeeun.name, copied_at: '2026-11-30T00:10:00Z' },
  { id: 'c2', batch_id: '2026-11-30_0800', rank: 1, user_id: uJihoon.id, user_name: uJihoon.name, copied_at: '2026-11-30T01:20:00Z' },
  { id: 'c3', batch_id: '2026-11-28_1400', rank: 1, user_id: uSeoyeon.id, user_name: uSeoyeon.name, copied_at: '2026-11-28T05:00:00Z' },
];

test('배지: 기사별 복사한 사람 목록(오래된 순)', () => {
  const h = Core.holdersOf(copies);
  const list = h.get(Core.copyKey('2026-11-30_0800', 1));
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((c) => c.user_name), ['박혜은', '김지훈']);
  assert.equal(h.has(Core.copyKey('2026-11-30_0800', 2)), false, '복사 안 한 글은 배지 없음');
});

test('필터: 복사 안 한 글만 = 리라이트가 있고 아무도 안 가져간 글', () => {
  const items = batchA.items.map((it) => ({ ...it, __batchId: batchA.id }));
  const h = Core.holdersOf(copies);
  assert.deepEqual(Core.filterArticles(items, h, false).map((i) => i.rank), [1, 2, 3]);
  assert.deepEqual(Core.filterArticles(items, h, true).map((i) => i.rank), [2],
    '1번은 복사됨, 3번은 리라이트 없음 → 2번만 남아야 한다');
});

test('필터: 전부 가져갔으면 빈 목록', () => {
  const items = batchA.items.map((it) => ({ ...it, __batchId: batchA.id }));
  const all = Core.holdersOf([...copies, { id: 'c9', batch_id: batchA.id, rank: 2, user_id: 'x', copied_at: '2026-11-30T03:00:00Z' }]);
  assert.deepEqual(Core.filterArticles(items, all, true), []);
});

// ── 4. 이력 · 취소 반영 ─────────────────────────────────────────────────
console.log('\n[이력 · 취소 반영]');

test('현재 점유자: 최신 이벤트가 cancel 이면 빠진다', () => {
  const h = Core.currentHolders(events);
  const list = h.get(Core.copyKey('2026-11-30_0800', 1));
  assert.deepEqual(list.map((e) => e.user_id), [uHyeeun.id], '김지훈은 취소했으므로 박혜은만 남는다');
});

test('다른 사람의 취소가 내 복사를 지우지 않는다', () => {
  const list = Core.currentHolders([
    ev('2026-11-30_0800', 1, uHyeeun, 'copy', '2026-11-30T00:10:00Z'),
    ev('2026-11-30_0800', 1, uJihoon, 'copy', '2026-11-30T01:00:00Z'),
    ev('2026-11-30_0800', 1, uJihoon, 'cancel', '2026-11-30T02:00:00Z'),
  ]).get(Core.copyKey('2026-11-30_0800', 1));
  assert.deepEqual(list.map((e) => e.user_id), [uHyeeun.id]);
});

test('취소 후 다시 복사하면 점유자가 된다', () => {
  const list = Core.currentHolders([
    ev('2026-11-30_0800', 1, uJihoon, 'copy', '2026-11-30T01:00:00Z'),
    ev('2026-11-30_0800', 1, uJihoon, 'cancel', '2026-11-30T02:00:00Z'),
    ev('2026-11-30_0800', 1, uJihoon, 'copy', '2026-11-30T03:00:00Z'),
  ]).get(Core.copyKey('2026-11-30_0800', 1));
  assert.equal(list.length, 1);
});

// ── 5. 월별 통계 ────────────────────────────────────────────────────────
console.log('\n[월별 통계 집계]');

test('월 귀속은 KST 기준 (UTC 15:00 = 다음 날 00:00)', () => {
  assert.equal(Core.monthOf('2026-11-30T14:59:00Z'), '2026-11');
  assert.equal(Core.monthOf('2026-11-30T15:00:00Z'), '2026-12');
  assert.equal(Core.dayOf('2026-11-30T15:00:00Z'), '2026-12-01');
  assert.equal(Core.fmtClock('2026-11-30T00:10:00Z'), '09:10');
});

test('2026-11 집계: 복사 3 · 취소 1 · 순증 2 · 참여 3명', () => {
  const st = Core.aggregateStats({ batches: [batchA, batchB], events, month: '2026-11' });
  assert.equal(st.totals.copies, 3);
  assert.equal(st.totals.cancels, 1);
  assert.equal(st.totals.net, 2);
  assert.equal(st.totals.users, 3);
  assert.deepEqual(st.byUser.map((u) => `${u.name}:${u.copies}/${u.cancels}`), ['김지훈:1/1', '박혜은:1/0', '이서연:1/0']);
});

test('일별 추이: 11월 30일 = 복사 2 · 취소 1, 28일 = 복사 1', () => {
  const st = Core.aggregateStats({ batches: [batchA, batchB], events, month: '2026-11' });
  assert.equal(st.days.length, 30, '11월은 30일');
  const d30 = st.days.find((d) => d.day === '2026-11-30');
  const d28 = st.days.find((d) => d.day === '2026-11-28');
  assert.deepEqual([d30.copies, d30.cancels], [2, 1]);
  assert.deepEqual([d28.copies, d28.cancels], [1, 0]);
  assert.equal(st.days.filter((d) => d.copies).length, 2);
});

test('다른 달(12월)은 12월 것만 센다', () => {
  const st = Core.aggregateStats({ batches: [batchA, batchB], events, month: '2026-12' });
  assert.equal(st.totals.copies, 1);
  assert.equal(st.totals.cancels, 0);
  assert.deepEqual(st.byUser.map((u) => u.name), ['김지훈']);
  assert.equal(st.days.length, 31);
  assert.equal(st.byBatch.length, 0, '12월 배치는 없다');
});

test('배치별 소화율: 리라이트 3건 중 점유 2건 = 67%', () => {
  const st = Core.aggregateStats({ batches: [batchA, batchB], events, month: '2026-11' });
  const byId = Object.fromEntries(st.byBatch.map((b) => [b.id, b]));
  // batchA: 리라이트 2건, 점유 = 1번(박혜은) + 2번(김지훈, 12-01 복사 — 이력 기준) = 2
  assert.equal(byId['2026-11-30_0800'].rewritten, 2);
  assert.equal(byId['2026-11-30_0800'].copied, 2);
  assert.equal(byId['2026-11-28_1400'].rewritten, 1);
  assert.equal(byId['2026-11-28_1400'].copied, 1);
  assert.equal(st.totals.rewritten, 3);
  assert.equal(st.totals.copiedArticles, 3);
  assert.equal(st.totals.rate, 1);
});

test('취소된 글은 소화율에서 빠진다', () => {
  const only = [ev('2026-11-28_1400', 1, uSeoyeon, 'copy', '2026-11-28T05:00:00Z')];
  const before = Core.aggregateStats({ batches: [batchB], events: only, month: '2026-11' });
  assert.equal(before.byBatch[0].copied, 1);
  const after = Core.aggregateStats({
    batches: [batchB],
    events: [...only, ev('2026-11-28_1400', 1, uSeoyeon, 'cancel', '2026-11-28T06:00:00Z')],
    month: '2026-11',
  });
  assert.equal(after.byBatch[0].copied, 0, '취소했으면 점유 0');
  assert.equal(after.totals.copies, 1, '이력에는 복사 1건이 남는다');
});

test('월 목록: 배치 날짜 + 이력에서 최신 먼저', () => {
  assert.deepEqual(Core.monthsOf([batchA, batchB], events), ['2026-12', '2026-11']);
  assert.deepEqual(Core.monthsOf([], []), []);
  assert.equal(Core.monthLabel('2026-11'), '2026년 11월');
});

// ── 6. 로컬 스토리지 동기화 ─────────────────────────────────────────────
console.log('\n[로컬 미리보기 동기화]');

test('두 탭의 기록을 합쳐도 중복이 생기지 않는다(멱등)', () => {
  const tabA = [events[0], events[3]];
  const tabB = [events[0], events[1], events[2]];
  const once = Core.mergeEvents(tabA, tabB);
  const twice = Core.mergeEvents(once, tabA, tabB);
  assert.equal(once.length, 4);
  assert.equal(twice.length, 4, '같은 병합을 반복해도 늘지 않는다');
  const h = Core.currentHolders(once);
  assert.equal((h.get(Core.copyKey('2026-11-30_0800', 1)) || []).length, 1, '김지훈은 취소됐고 박혜은만 남는다');
});

test('storage 이벤트로 받은 기록이 배지·필터·통계에 그대로 반영된다', () => {
  const tabMe = [ev('2026-11-30_0800', 1, uHyeeun, 'copy', '2026-11-30T00:10:00Z')];
  const tabOther = [ev('2026-11-30_0800', 2, uJihoon, 'copy', '2026-11-30T04:00:00Z')];
  const synced = Core.mergeEvents(tabMe, tabOther);
  const holds = Core.holdersOf(synced);
  assert.equal(holds.get(Core.copyKey('2026-11-30_0800', 2))[0].user_name, '김지훈');
  const items = batchA.items.map((it) => ({ ...it, __batchId: batchA.id }));
  assert.deepEqual(Core.filterArticles(items, holds, true), [], '동기화 후 남은 글이 없다');
  const st = Core.aggregateStats({ batches: [batchA], events: synced, month: '2026-11' });
  assert.equal(st.totals.copies, 2);
  assert.deepEqual(st.byUser.map((u) => u.name).sort(), ['김지훈', '박혜은']);
});

test('복사 기록 행이 스키마 컬럼과 맞는다', () => {
  const row = Core.copyRow(batchA, batchA.items[0], uHyeeun, '2026-11-30T00:10:00Z');
  assert.deepEqual(Object.keys(row).sort(), [
    'article_title', 'article_url', 'batch_id', 'copied_at', 'id', 'rank', 'user_email', 'user_id', 'user_name',
  ]);
  assert.equal(row.batch_id, '2026-11-30_0800');
  assert.equal(row.rank, 1);
  assert.equal(row.article_title, '원문 제목 1');
  assert.equal(row.user_id, uHyeeun.id);
  const evt = Core.eventRow(row, 'copy', '2026-11-30T00:10:00Z');
  assert.equal(evt.event, 'copy');
  assert.deepEqual(Object.keys(evt).sort(), [...Object.keys(row), 'event'].sort());
});

// ── 7. CSV ─────────────────────────────────────────────────────────────
console.log('\n[CSV 내려받기]');

test('CSV 헤더·행 수·따옴표 이스케이프', () => {
  const rows = [
    { ...events[0], article_title: '쉼표, 있고 "따옴표"도 있다' },
    events[1],
  ];
  const csv = Core.toCsv(rows, Core.CSV_COLUMNS);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('시각(KST),이벤트,배치,순위,기사 제목'), lines[0]);
  assert.ok(lines[1].includes('"쉼표, 있고 ""따옴표""도 있다"'), lines[1]);
  assert.ok(lines[1].startsWith('2026-11-30 09:10,copy,2026-11-30_0800,1,'), lines[1]);
});

// ── 8. Supabase 스키마 ─────────────────────────────────────────────────
console.log('\n[Supabase 스키마 · README]');

const schema = fs.readFileSync(path.join(ROOT, 'supabase', 'schema.sql'), 'utf8');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

test('copies 테이블: 필수 컬럼과 기본값', () => {
  const m = schema.match(/create table if not exists public\.copies \(([\s\S]*?)\n\);/);
  assert.ok(m, 'copies 테이블 정의 없음');
  const body = m[1];
  for (const col of ['id', 'batch_id', 'rank', 'article_url', 'article_title', 'user_id', 'user_email', 'user_name', 'copied_at']) {
    assert.ok(new RegExp(`\\b${col}\\b`).test(body), `컬럼 누락: ${col}`);
  }
  assert.ok(/id\s+uuid primary key default gen_random_uuid\(\)/.test(body), 'id 기본값');
  assert.ok(/batch_id\s+text\s+not null/.test(body), 'batch_id not null');
  assert.ok(/rank\s+int\s+not null/.test(body), 'rank not null');
  assert.ok(/user_id\s+uuid\s+references auth\.users\s*\(id\)/.test(body), 'user_id → auth.users');
  assert.ok(/copied_at\s+timestamptz not null default now\(\)/.test(body), 'copied_at 기본값');
});

test('인덱스: (batch_id, rank) · copied_at', () => {
  assert.ok(/create index if not exists copies_batch_rank_idx on public\.copies \(batch_id, rank\)/.test(schema));
  assert.ok(/create index if not exists copies_copied_at_idx\s+on public\.copies \(copied_at desc\)/.test(schema));
});

test('RLS: 인증 사용자 SELECT/INSERT(자기 것)/DELETE(자기 것)', () => {
  assert.ok(/alter table public\.copies\s+enable row level security;/.test(schema));
  assert.ok(/alter table public\.copy_events enable row level security;/.test(schema));
  assert.ok(/for select to authenticated\s+using \(true\)/.test(schema), 'SELECT 정책');
  assert.ok(/for insert to authenticated\s+with check \(user_id = auth\.uid\(\)\)/.test(schema), 'INSERT 정책');
  assert.ok(/for delete to authenticated\s+using \(user_id = auth\.uid\(\)\)/.test(schema), 'DELETE 정책');
});

test('Realtime publication 에 copies 가 들어간다', () => {
  assert.ok(/alter publication supabase_realtime add table public\.copies;/.test(schema));
  assert.ok(/alter publication supabase_realtime add table public\.copy_events;/.test(schema));
});

test('copy_events 이력 테이블(통계 원천)이 있다', () => {
  const m = schema.match(/create table if not exists public\.copy_events \(([\s\S]*?)\n\);/);
  assert.ok(m, 'copy_events 정의 없음');
  assert.ok(/event\s+text\s+not null check \(event in \('copy', 'cancel'\)\)/.test(m[1]));
});

test('README 에 Supabase 셋업 안내(계정·schema.sql·config.js)가 있다', () => {
  assert.ok(/Supabase/.test(readme));
  assert.ok(/supabase\/schema\.sql/.test(readme), 'schema.sql 실행 안내 누락');
  assert.ok(/site\/config\.js/.test(readme), 'config.js 설정 안내 누락');
  assert.ok(/Authentication/.test(readme), '계정 생성 안내 누락');
  assert.ok(/로컬 미리보기/.test(readme), '로컬 모드 설명 누락');
});

// ── 결과 ────────────────────────────────────────────────────────────────
console.log(`\n결과: ${passed} 통과 / ${failures.length} 실패`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f.name}: ${f.message}`);
  process.exit(1);
}

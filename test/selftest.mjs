#!/usr/bin/env node
// 자체 시험 — 2·3단계(배치·품질게이트) 회귀 점검. 네트워크·API 키 없이 돈다.
//
//   node test/selftest.mjs
//
//  · 품질 게이트: 실제 샘플(test/fixtures/sample-2235 1위) 합격 + 의도적 불합격 6종
//  · --prune: 불합격 항목 제거 + rewrite-queue.json
//  · 수집 중복 판정: id 추출·건너뛰기·기존 raw.json 스캔
//  · 시험 자료는 test/fixtures/ 에서 읽는다(data/ 는 실제 수집분만 둔다)
//  · 청크 계획: 30건 → 5청크(1-6/7-12/13-18/19-24/25-30)
//  · 모델 출력 파싱(JSON/레거시) · 사진 병합
//  · 배치 E2E(--mock): 5청크 병렬 → 도중 중단 → 이어쓰기(빠진 랭크만 재생성) → 병합

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'test', 'tmp');
const NODE = process.execPath;

const { checkItem } = await import('../lib/rewrite-quality.mjs');
const { articleIdFromUrl, itemId, splitNewArticles, loadExistingIds, uniqueBatchDir } = await import('../lib/collect-dedupe.mjs');
const { planChunks, computePending } = await import('../lib/rewrite-batch.mjs');
const { parseRewriteOutput, mergeOriginalImages, buildRewritePrompt } = await import('../lib/rewrite-prompt.mjs');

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
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const clone = (x) => JSON.parse(JSON.stringify(x));

// ── 실제 샘플 ────────────────────────────────────────────────────────────
const SAMPLE_DIR = path.join(ROOT, 'test', 'fixtures', 'sample-2235');
const sampleRaw = readJson(path.join(SAMPLE_DIR, 'raw.json'));
const sampleOut = readJson(path.join(SAMPLE_DIR, 'rewritten.json'));
const raw1 = sampleRaw.items[0];
const out1 = sampleOut.items[0];
const codes = (rep) => rep.failures.map((f) => f.code);

console.log('\n[품질 게이트] 실제 샘플 + 의도적 불합격');

test('샘플 1위는 합격 (유사도 <= 0.5, 분량 >= 50%, 인용 보존)', () => {
  const rep = checkItem(raw1, out1);
  assert.equal(rep.pass, true, `불합격: ${JSON.stringify(rep.failures)}`);
  assert.ok(rep.metrics.similarity <= 0.5, `유사도 ${rep.metrics.similarity}`);
  assert.ok(rep.metrics.lengthRatio >= 0.5, `분량 ${rep.metrics.lengthRatio}`);
  assert.equal(rep.metrics.quotes.missing, 0, '인용문 누락');
});

test('고유사도: 원문을 그대로 베끼면 similarity + paragraph_structure 불합격', () => {
  const copy = { rank: raw1.rank, title: raw1.title, titleAlt: [raw1.title, raw1.title], blocks: clone(raw1.blocks) };
  const rep = checkItem(raw1, copy);
  assert.equal(rep.pass, false);
  assert.ok(codes(rep).includes('similarity'), `codes=${codes(rep)}`);
  assert.ok(codes(rep).includes('paragraph_structure'), `codes=${codes(rep)}`);
  assert.ok(rep.metrics.similarity > 0.9);
});

test('50% 미만 분량: length 불합격', () => {
  const body = out1.blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
  const short = {
    rank: raw1.rank,
    title: out1.title,
    titleAlt: out1.titleAlt,
    blocks: [{ type: 'text', text: body.slice(0, Math.floor(body.length * 0.35)) }],
  };
  const rep = checkItem(raw1, short);
  assert.equal(rep.pass, false);
  assert.ok(codes(rep).includes('length'), `codes=${codes(rep)}`);
  assert.ok(rep.metrics.lengthRatio < 0.5);
});

test('자리표시자: __REST__ / [확인 필요] / 빈 블록 불합격', () => {
  for (const marker of ['__REST__', '[확인 필요]']) {
    const bad = clone(out1);
    bad.blocks.push({ type: 'text', text: `${marker} 이후 내용` });
    const rep = checkItem(raw1, bad);
    assert.ok(codes(rep).includes('placeholder'), `${marker} → codes=${codes(rep)}`);
  }
  const empty = clone(out1);
  empty.blocks.push({ type: 'text', text: '   ' });
  assert.ok(codes(checkItem(raw1, empty)).includes('placeholder'), '빈 블록');
  // 2문장 요약
  const summary = { ...clone(out1), blocks: clone(out1.blocks).filter((b) => b.type === 'text').slice(0, 2) };
  assert.ok(codes(checkItem(raw1, summary)).includes('summary'), '2문장 요약');
});

test('금지 표현: 원문에 없던 것이 2개면 style 불합격, 1개면 경고만', () => {
  const one = clone(out1);
  one.blocks.push({ type: 'text', text: '현장 분위기는 물씬 달아올랐다.' });
  const oneRep = checkItem(raw1, one);
  assert.ok(!codes(oneRep).includes('style'), `1개인데 불합격: ${codes(oneRep)}`);
  assert.ok(oneRep.warnings.some((w) => w.code === 'style_one'));

  const two = clone(out1);
  two.blocks.push({ type: 'text', text: '현장 분위기는 물씬 달아올랐다.' });
  two.blocks.push({ type: 'text', text: '눈길이 쏠리는 대목이다.' });
  const twoRep = checkItem(raw1, two);
  assert.ok(codes(twoRep).includes('style'), `2개인데 통과: ${codes(twoRep)}`);
});

test('문단 1:1 대응: 문단 수·경계가 같으면 paragraph_structure 불합격', () => {
  const sameParas = clone(out1);
  sameParas.blocks = raw1.blocks
    .filter((b) => b.type === 'text')
    .map((b) => ({ type: 'text', text: b.text.replaceAll('했다', '밝혔다') }));
  const rep = checkItem(raw1, sameParas);
  assert.ok(codes(rep).includes('paragraph_structure'), `codes=${codes(rep)}`);
});

test('인용문 변형: 따옴표 안을 바꾸면 quote 불합격', () => {
  const bad = clone(out1);
  const q = bad.blocks.find((b) => b.type === 'text' && b.text.includes('"'));
  q.text = q.text.replace('"극단적 시도도 세 번 정도 했다.', '"여러 번 시도했다.');
  const rep = checkItem(raw1, bad);
  assert.ok(codes(rep).includes('quote'), `codes=${codes(rep)}`);
});

// ── --prune ─────────────────────────────────────────────────────────────
console.log('\n[--prune] 불합격 제거 + 재작성 큐');

await testAsync('--prune 이 불합격만 지우고 rewrite-queue.json 을 남긴다', async () => {
  const dir = path.join(TMP, 'prune');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const raw = { date: '2026-11-30', time: '09:00', count: 2, items: [clone(raw1), clone({ ...raw1, rank: 2 })] };
  const good = clone(out1);
  const bad = clone(out1);
  bad.rank = 2;
  bad.blocks = [{ type: 'text', text: '__REST__' }];
  await fs.writeFile(path.join(dir, 'raw.json'), JSON.stringify(raw, null, 2));
  const partFile = path.join(dir, 'rewritten.part-1-6.json');
  await fs.writeFile(partFile, JSON.stringify({ date: raw.date, time: raw.time, part: '1-6', items: [good, bad] }, null, 2));

  let code = 0;
  try {
    execFileSync(
      NODE,
      [path.join(ROOT, 'lib/rewrite-quality.mjs'), '--file', partFile, '--raw', path.join(dir, 'raw.json'), '--prune'],
      { cwd: ROOT, stdio: 'pipe' },
    );
  } catch (err) {
    code = err.status; // 불합격이 있었으므로 1 — 제거는 이미 끝났다
  }
  assert.equal(code, 1, '불합격이 있으면 종료 코드 1');

  const after = readJson(partFile);
  assert.deepEqual(after.items.map((i) => i.rank), [1], `남은 랭크 ${after.items.map((i) => i.rank)}`);
  const queue = readJson(path.join(dir, 'rewrite-queue.json'));
  assert.deepEqual(queue.ranks, [2], `queue ${JSON.stringify(queue.ranks)}`);
  assert.equal(queue.reason, 'quality-gate');
});

// ── 수집 중복 ───────────────────────────────────────────────────────────
console.log('\n[수집 중복 판정]');

test('기사 id 추출 (URL / id 필드 / 하위 호환)', () => {
  assert.equal(articleIdFromUrl('https://n.news.naver.com/article/108/0003491192'), '108/0003491192');
  assert.equal(itemId({ url: 'https://n.news.naver.com/article/009/0005771224' }), '009/0005771224');
  assert.equal(itemId({ id: '108/0003491192', url: 'x' }), '108/0003491192');
  assert.equal(itemId({ url: 'https://example.com/no-id' }), null);
});

test('이미 받은 기사는 건너뛰고 새 기사만 고른다', () => {
  const news = [
    { oid: '108', aid: '1', title: 'a' },
    { oid: '108', aid: '2', title: 'b' },
    { oid: '108', aid: '1', title: 'a 중복' },
  ];
  const { fresh, skipped } = splitNewArticles(news, new Set(['108/2']));
  assert.deepEqual(fresh.map((n) => `${n.oid}/${n.aid}`), ['108/1']);
  assert.equal(skipped.length, 2);
});

await testAsync('loadExistingIds 가 같은 날짜 폴더의 모든 raw.json 을 읽는다', async () => {
  const dateDir = path.join(TMP, 'dedupe', '2026-11-30');
  await fs.rm(path.join(TMP, 'dedupe'), { recursive: true, force: true });
  for (const [folder, ids] of [
    ['2235', ['108/1']],
    ['2243', ['108/2', '108/3']],
  ]) {
    await fs.mkdir(path.join(dateDir, folder), { recursive: true });
    await fs.writeFile(
      path.join(dateDir, folder, 'raw.json'),
      JSON.stringify({ items: ids.map((id) => ({ id: id.split('/').join('/'), url: `https://n.news.naver.com/article/${id}` })) }),
    );
  }
  const set = await loadExistingIds(dateDir);
  assert.equal(set.size, 3, `ids=${[...set]}`);
  assert.ok(set.has('108/3'));
});

await testAsync('같은 분 재실행은 기존 배치를 덮어쓰지 않고 -2/-3 폴더를 고른다', async () => {
  const dateDir = path.join(TMP, 'guard', '2026-11-30');
  await fs.mkdir(path.join(dateDir, '0900'), { recursive: true });
  await fs.writeFile(path.join(dateDir, '0900', 'raw.json'), '{}');
  assert.equal((await uniqueBatchDir(dateDir, '0900')).name, '0900-2');
  await fs.mkdir(path.join(dateDir, '0900-2'), { recursive: true });
  await fs.writeFile(path.join(dateDir, '0900-2', 'raw.json'), '{}');
  assert.equal((await uniqueBatchDir(dateDir, '0900')).name, '0900-3');
  assert.equal((await uniqueBatchDir(dateDir, '0930')).name, '0930');
});

// ── 청크 계획 ───────────────────────────────────────────────────────────
console.log('\n[청크 계획]');

test('30건 → 1-6 / 7-12 / 13-18 / 19-24 / 25-30', () => {
  const chunks = planChunks(Array.from({ length: 30 }, (_, i) => i + 1), 6);
  assert.deepEqual(chunks.map((c) => c.key), ['1-6', '7-12', '13-18', '19-24', '25-30']);
  assert.deepEqual(chunks[4].ranks, [25, 26, 27, 28, 29, 30]);
});

test('빠진 랭크만 있으면 그 랭크가 속한 청크만 만든다', () => {
  const chunks = planChunks([7, 8, 9, 10, 11, 12], 6);
  assert.deepEqual(chunks.map((c) => c.key), ['7-12']);
  assert.deepEqual(planChunks([3, 15], 6).map((c) => c.key), ['1-6', '13-18']);
});

test('이어쓰기 대상: 빠진 랭크 + 게이트 불합격 랭크만 pending, 합격분은 건드리지 않는다', () => {
  const rawDoc = { items: [clone(raw1), clone({ ...raw1, rank: 2 }), clone({ ...raw1, rank: 3 })] };
  const bad = clone(out1);
  bad.rank = 2;
  bad.blocks = [{ type: 'text', text: '__REST__' }];
  const byRank = new Map([
    [1, { item: clone(out1) }], // 합격
    [2, { item: bad }], // 게이트 불합격
  ]); // 3은 결과 없음
  const { pending, already } = computePending({ rawDoc, byRank, quality: true });
  assert.deepEqual(pending, [2, 3], `pending=${pending}`);
  assert.deepEqual(already, [1], `already=${already}`);
  assert.deepEqual(computePending({ rawDoc, byRank, quality: false }).pending, [3]);
  assert.deepEqual(computePending({ rawDoc, byRank, force: true }).pending, [1, 2, 3]);
});

// ── 프롬프트/파싱 ───────────────────────────────────────────────────────
console.log('\n[프롬프트 · 출력 파싱]');

test('프롬프트에 RULES.md 전문과 자기 점검 지시가 들어간다', () => {
  const rules = '규칙 본문 (가)(나)(다)\n\n■ 원문\n"""\n(여기에 기사 제목과 본문을 붙여넣는다)\n"""';
  const prompt = buildRewritePrompt({
    rulesText: rules,
    item: raw1,
    date: '2026-11-30',
    time: '09:00',
    outPath: 'data/2026-11-30/0900/rewritten.part-1-6.json',
    rawPath: 'data/2026-11-30/0900/raw.json',
  });
  assert.ok(prompt.includes('규칙 본문 (가)(나)(다)'), '규칙 전문 누락');
  assert.ok(prompt.includes('node lib/rewrite-quality.mjs --file data/2026-11-30/0900/rewritten.part-1-6.json'));
  assert.ok(prompt.includes('자기 점검'));
  assert.ok(prompt.includes(raw1.title), '기사 제목 누락');
  assert.ok(!prompt.includes('(여기에 기사 제목과 본문을 붙여넣는다)'), '템플릿 자리표시자가 남음');
});

test('JSON 출력 파싱 (코드블록 감싸기 포함)', () => {
  const text = '```json\n{"title":"새 제목","titleAlt":["대안1","대안2"],"blocks":[{"type":"text","text":"본문"},{"type":"text","added":true,"text":"추가"}]}\n```';
  const item = parseRewriteOutput(text, { rank: 3 });
  assert.equal(item.rank, 3);
  assert.equal(item.title, '새 제목');
  assert.equal(item.titleAlt.length, 2);
  assert.equal(item.blocks[1].added, true);
});

test('레거시 "제목/대안 제목/본문" 형식도 파싱', () => {
  const text = '제목: 새 제목\n대안 제목: 대안1 / 대안2\n본문: 첫 문단입니다.\n\n둘째 문단입니다.';
  const item = parseRewriteOutput(text, { rank: 1 });
  assert.equal(item.title, '새 제목');
  assert.deepEqual(item.titleAlt, ['대안1', '대안2']);
  assert.equal(item.blocks.length, 2);
});

test('--images 병합: 원문 사진을 문단 사이에 끼워 넣고 캡션 크레딧을 보존', () => {
  const raw = {
    rank: 1,
    blocks: [
      { type: 'text', text: '첫 문단' },
      { type: 'image', src: 'https://x/1.jpg', caption: '사진=연합뉴스' },
      { type: 'text', text: '둘째 문단' },
      { type: 'text', text: '셋째 문단' },
    ],
  };
  const out = { rank: 1, title: 't', titleAlt: [], blocks: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'text', text: 'c' }] };
  const merged = mergeOriginalImages(raw, out);
  const imgs = merged.blocks.filter((b) => b.type === 'image');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].caption, '사진=연합뉴스');
});

// ── 배치 E2E (mock) ────────────────────────────────────────────────────
console.log('\n[배치 E2E] 5청크 병렬 → 중단 → 이어쓰기 → 병합 (--mock --no-quality)');

await testAsync('30건 5청크 병렬 실행 + 도중 중단 후 빠진 랭크만 재생성', async () => {
  const dir = path.join(TMP, 'batch30');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });

  // 실제 수집 배치가 있으면 그것을, 없으면 샘플 5건을 돌려 30건을 만든다
  const realBatch = path.join(ROOT, 'test', 'fixtures', 'sample-2243', 'raw.json');
  let rawDoc;
  try {
    await fs.access(realBatch);
    rawDoc = readJson(realBatch);
  } catch {
    const base = sampleRaw.items;
    rawDoc = {
      date: '2026-11-30',
      time: '09:00',
      source: 'naver',
      count: 30,
      items: Array.from({ length: 30 }, (_, i) => {
        const src = base[i % base.length];
        return { ...clone(src), rank: i + 1, id: `${100 + i}/${String(1000 + i)}`, title: `${src.title} (${i + 1})` };
      }),
    };
  }
  await fs.writeFile(path.join(dir, 'raw.json'), JSON.stringify(rawDoc, null, 2));

  let code = 0;
  try {
    execFileSync(NODE, [path.join(ROOT, 'lib/rewrite-batch.mjs'), '--dir', dir, '--mock', '--no-quality', '--crash-on-rank', '7'], {
      cwd: ROOT,
      stdio: 'pipe',
    });
  } catch (err) {
    code = err.status;
  }
  assert.equal(code, 1, '중단 실행은 미완료(1)로 끝나야 한다');

  const names = (await fs.readdir(dir)).filter((n) => n.startsWith('rewritten.part-')).sort();
  assert.deepEqual(names, [
    'rewritten.part-1-6.json',
    'rewritten.part-13-18.json',
    'rewritten.part-19-24.json',
    'rewritten.part-25-30.json',
  ], `parts=${names}`);

  const firstRun = readJson(path.join(dir, 'rewrite-last-run.json'));
  assert.deepEqual(firstRun.generated, [1, 2, 3, 4, 5, 6, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
  assert.deepEqual(firstRun.merge.missing, [7, 8, 9, 10, 11, 12]);

  execFileSync(NODE, [path.join(ROOT, 'lib/rewrite-batch.mjs'), '--dir', dir, '--mock', '--no-quality'], { cwd: ROOT, stdio: 'pipe' });
  const second = readJson(path.join(dir, 'rewrite-last-run.json'));
  assert.deepEqual(second.pending, [7, 8, 9, 10, 11, 12], `재개 pending=${second.pending}`);
  assert.deepEqual(second.generated, [7, 8, 9, 10, 11, 12], `재개 generated=${second.generated}`);

  const final = readJson(path.join(dir, 'rewritten.json'));
  assert.equal(final.items.length, 30);
  assert.deepEqual(final.items.map((i) => i.rank), Array.from({ length: 30 }, (_, i) => i + 1));
});

// ── 결과 ────────────────────────────────────────────────────────────────
await fs.rm(TMP, { recursive: true, force: true }).catch(() => {});

console.log(`\n결과: ${passed} 통과 / ${failures.length} 실패`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f.name}: ${f.message}`);
  process.exit(1);
}

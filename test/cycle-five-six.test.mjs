#!/usr/bin/env node
// 5·6단계 회귀 시험 — 배포 설정 · publish.mjs · auto-cycle.mjs(락·무진행·파이프라인).
//
//   node test/cycle-five-six.test.mjs
//
// 네트워크·Vercel 계정·AI 키 없이 돈다. 리라이트는 --mock, 배포 CLI 는 가짜 스크립트를 쓴다.
// 실제로 만들어진 파일은 test/tmp/cycle 아래에만 두고 끝나면 지운다(data/ 에는 아무것도 남기지 않는다).

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'test', 'tmp', 'cycle');
const NODE = process.execPath;
const SITE = path.join(ROOT, 'site');
const SAMPLE_2235 = path.join(ROOT, 'test', 'fixtures', 'sample-2235');
const SAMPLE_2243 = path.join(ROOT, 'test', 'fixtures', 'sample-2243');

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

function run(args, { cwd = ROOT, timeout = 60_000 } = {}) {
  try {
    const stdout = execFileSync(NODE, args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return { code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fresh(name) {
  const dir = path.join(TMP, name);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/** 샘플 배치를 시험용 데이터 루트로 복사한다 (원본 data/ 는 건드리지 않는다) */
async function copyBatch(dataDir, sample, folder = '1000') {
  const dest = path.join(dataDir, '2026-11-30', folder);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.cp(sample, dest, { recursive: true });
  return dest;
}

async function waitFor(cond, { timeout = 6000, step = 50 } = {}) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await cond()) return true;
    await sleep(step);
  }
  return false;
}

// ── 5단계: vercel.json ─────────────────────────────────────────────────
console.log('\n[5단계] vercel.json — 검색 차단 · no-store 헤더');

test('site/vercel.json 이 있고 헤더·cleanUrls 가 스펙대로다', () => {
  const doc = readJson(path.join(SITE, 'vercel.json'));
  assert.equal(doc.cleanUrls, true, 'cleanUrls: true');
  const all = doc.headers.find((h) => h.source === '/(.*)');
  assert.ok(all, '모든 경로 헤더(/(.*))가 없음');
  const robots = all.headers.find((h) => h.key === 'X-Robots-Tag');
  assert.equal(robots?.value, 'noindex, nofollow', `X-Robots-Tag=${robots?.value}`);
  for (const f of ['/data.js', '/config.js']) {
    const h = doc.headers.find((x) => x.source === f);
    const cc = h?.headers.find((x) => x.key === 'Cache-Control');
    assert.equal(cc?.value, 'no-store, max-age=0', `${f} Cache-Control=${cc?.value}`);
  }
});

test('모든 헤더 source 가 / 로 시작한다 (Vercel 규칙)', () => {
  const doc = readJson(path.join(SITE, 'vercel.json'));
  for (const h of doc.headers) assert.ok(h.source.startsWith('/'), `잘못된 source: ${h.source}`);
});

test('robots.txt 가 전체 크롤링을 막는다', () => {
  const txt = readFileSync(path.join(SITE, 'robots.txt'), 'utf8');
  assert.match(txt, /User-agent:\s*\*/);
  assert.match(txt, /Disallow:\s*\//);
});

// ── 5단계: publish.mjs ─────────────────────────────────────────────────
console.log('\n[5단계] publish.mjs — 빌드 · --dry-run · 배포 기록');

await testAsync('--build-only 는 site/data.js 만 만들고 배포하지 않는다', async () => {
  const root = await fresh('publish-build');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  await fs.mkdir(siteDir, { recursive: true });
  await copyBatch(dataDir, SAMPLE_2235);
  const res = run([
    'publish.mjs', '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, siteDir), '--build-only',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const built = readFileSync(path.join(siteDir, 'data.js'), 'utf8');
  assert.ok(built.startsWith('window.ARCHIVE = '), 'data.js 형식');
  const archive = JSON.parse(built.replace(/^window\.ARCHIVE = /, '').replace(/;\s*$/, ''));
  assert.deepEqual(archive.batches.map((b) => b.id), ['2026-11-30_1000'], '배치 id 는 <날짜>_<폴더명>');
  assert.equal(archive.batches[0].doneCount, 1, '리라이트 1건');
  assert.ok(!existsSync(path.join(dataDir, 'last-publish.json')), '--build-only 는 배포 기록을 남기지 않는다');
  assert.match(res.stdout, /빌드만 했습니다/);
});

await testAsync('--dry-run 은 배포하지 않고, Vercel CLI 가 없어도 성공한다', async () => {
  const root = await fresh('publish-dry');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  await fs.mkdir(siteDir, { recursive: true });
  await copyBatch(dataDir, SAMPLE_2235);
  // site/vercel.json 이 없는 상태 → 경고가 나와야 한다
  const res = run([
    'publish.mjs', '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, siteDir), '--dry-run',
  ]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /실행하지 않았습니다 \(--dry-run\)/);
  assert.match(res.stdout, /빌드: .*배치 1개/, '빌드 요약이 보여야 한다');
  assert.match(res.stdout, /vercel\.json 이 없습니다/, '헤더 점검 경고');
  assert.match(res.stdout, /config\.js 가 비어 있습니다/, '로그인 게이트 경고');
  assert.ok(!existsSync(path.join(dataDir, 'last-publish.json')), 'dry-run 은 기록을 남기지 않는다');
});

await testAsync('실제 배포는 vercel --prod --yes 를 부르고 URL·기록을 남긴다', async () => {
  const root = await fresh('publish-real');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  await fs.mkdir(siteDir, { recursive: true });
  await fs.cp(path.join(SITE, 'vercel.json'), path.join(siteDir, 'vercel.json'));
  await fs.cp(path.join(SITE, 'index.html'), path.join(siteDir, 'index.html'));
  await copyBatch(dataDir, SAMPLE_2235, '1200');

  const fake = path.join(root, 'fake-vercel.mjs');
  writeFileSync(
    fake,
    `#!/usr/bin/env node\nconst a = process.argv.slice(2).join(' ');\n` +
      `if (!a.includes('--prod') || !a.includes('--yes')) { console.error('missing flags: ' + a); process.exit(9); }\n` +
      `console.log('Vercel CLI 99.0.0');\nconsole.log('Production: https://fastview-content1-news-abc123.vercel.app [42s]');\n`,
    'utf8',
  );
  chmodSync(fake, 0o755);

  const res = run([
    'publish.mjs', '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, siteDir),
    '--vercel', fake, '--project', 'fastview-content1-news',
  ]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const record = readJson(path.join(dataDir, 'last-publish.json'));
  assert.equal(record.url, 'https://fastview-content1-news-abc123.vercel.app');
  assert.equal(record.mode, 'vercel');
  assert.deepEqual(record.batches.map((b) => b.id), ['2026-11-30_1200']);
  assert.equal(record.vercelConfigOk, true, 'vercel.json 헤더 점검');
  assert.match(res.stdout, /--name fastview-content1-news/, '프로젝트 이름 전달');
});

await testAsync('배포가 실패하면 종료 코드 1 이고 last-publish.json 을 남기지 않는다', async () => {
  const root = await fresh('publish-fail');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  await fs.mkdir(siteDir, { recursive: true });
  await copyBatch(dataDir, SAMPLE_2235, '1300');
  const fake = path.join(root, 'fake-vercel-fail.mjs');
  writeFileSync(fake, '#!/usr/bin/env node\nconsole.error("Error: not logged in");\nprocess.exit(3);\n', 'utf8');
  chmodSync(fake, 0o755);
  const res = run([
    'publish.mjs', '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, siteDir), '--vercel', fake,
  ]);
  assert.equal(res.code, 1, '배포 실패는 1');
  assert.match(res.stderr, /배포 실패/);
  assert.ok(!existsSync(path.join(dataDir, 'last-publish.json')));
});

// ── 6단계: auto-cycle 락 ───────────────────────────────────────────────
console.log('\n[6단계] auto-cycle — 단일 실행 락');

function spawnCycle(args) {
  return spawn(NODE, ['auto-cycle.mjs', ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
}

await testAsync('실행 중이면 겹쳐 돌지 않고 종료 코드 4 로 끝난다', async () => {
  const root = await fresh('lock-busy');
  const dataDir = path.join(root, 'data');
  const batch = await copyBatch(dataDir, SAMPLE_2235);
  const lockFile = path.join(dataDir, '.auto-cycle.lock');
  const holder = spawnCycle(['--test-hold-lock', '4', '--data', path.relative(ROOT, dataDir)]);
  const up = await waitFor(() => existsSync(lockFile));
  assert.ok(up, '락 파일이 만들어지지 않음');

  const lock = readJson(lockFile);
  assert.equal(lock.pid, holder.pid, `락 pid=${lock.pid}, 보유자=${holder.pid}`);
  assert.ok(lock.startedAt && lock.stage && lock.script, 'PID·시작시각·단계·스크립트가 기록돼야 한다');

  const res = run([
    'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--skip-rewrite',
    '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, path.join(root, 'site')),
  ]);
  assert.equal(res.code, 4, `락 충돌은 4 (stdout=${res.stdout}, stderr=${res.stderr})`);
  assert.match(res.stderr, /이미 실행 중인 사이클이 있습니다/);

  await new Promise((r) => holder.on('close', r));
  assert.ok(!existsSync(lockFile), '보유자가 끝나면 락이 지워져야 한다');
});

await testAsync('죽은 PID·남의 PID 락은 묵은 락으로 정리하고 진행한다', async () => {
  const root = await fresh('lock-stale');
  const dataDir = path.join(root, 'data');
  const batch = await copyBatch(dataDir, SAMPLE_2235);
  const lockFile = path.join(dataDir, '.auto-cycle.lock');

  for (const holder of [
    { pid: 999_999, startedAt: '2026-01-01T00:00:00.000Z', stage: 'rewrite', script: path.join(ROOT, 'auto-cycle.mjs') },
    { pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z', stage: 'rewrite', script: '/other/auto-cycle.mjs' }, // 살아 있지만 우리 스크립트가 아님
  ]) {
    await fs.writeFile(lockFile, JSON.stringify(holder) + '\n', 'utf8');
    const res = run([
      'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--skip-rewrite',
      '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, path.join(root, 'site')),
    ]);
    assert.equal(res.code, 0, res.stderr + res.stdout);
    assert.match(res.stderr + res.stdout, /묵은 락 정리/);
    assert.ok(!existsSync(lockFile), '묵은 락은 지워져야 한다');
  }
});

await testAsync('--force 는 살아 있는 락도 정리하고 시작한다', async () => {
  const root = await fresh('lock-force');
  const dataDir = path.join(root, 'data');
  const batch = await copyBatch(dataDir, SAMPLE_2235);
  const lockFile = path.join(dataDir, '.auto-cycle.lock');
  const holder = spawnCycle(['--test-hold-lock', '3', '--data', path.relative(ROOT, dataDir)]);
  assert.ok(await waitFor(() => existsSync(lockFile)), '락 파일 생성 대기 실패');
  const res = run([
    'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--skip-rewrite', '--force',
    '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, path.join(root, 'site')),
  ]);
  holder.kill('SIGKILL');
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.match(res.stderr + res.stdout, /--force: 기존 락을 정리/);
});

// ── 6단계: 무진행 감지 ─────────────────────────────────────────────────
console.log('\n[6단계] auto-cycle — 무진행(스톨) 감지');

await testAsync('산출이 멈추면 프로세스 트리를 죽이고 종료 코드 5 · 이력 stalled', async () => {
  const root = await fresh('stall');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  const batch = await copyBatch(dataDir, SAMPLE_2235);
  const started = Date.now();
  const res = run(
    [
      'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--test-hang-rewrite', '30',
      '--stale-minutes', '0.02', '--first-output-minutes', '0.02', '--poll-seconds', '0.1',
      '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, siteDir), '--no-notify',
    ],
    { timeout: 30_000 },
  );
  const elapsed = Date.now() - started;
  assert.equal(res.code, 5, `스톨은 5 (stdout=${res.stdout})`);
  assert.ok(elapsed < 15_000, `너무 오래 걸렸다: ${elapsed}ms`);
  assert.match(res.stdout, /진행 감지/);
  const history = readFileSync(path.join(dataDir, 'auto-cycle-history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = history[history.length - 1];
  assert.equal(last.status, 'stalled');
  assert.ok(last.reason === 'first-output' || last.reason === 'stall', `reason=${last.reason}`);
  assert.ok(!existsSync(path.join(dataDir, '.auto-cycle.lock')), '중단 후 락이 지워져야 한다');
});

// ── 6단계: 전체 파이프라인 ─────────────────────────────────────────────
console.log('\n[6단계] auto-cycle — 전체 파이프라인(--mock)');

await testAsync('수집 건너뜀 → 리라이트 → 품질 점검 → 빌드까지 한 사이클로 끝난다', async () => {
  const root = await fresh('pipeline');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  const batch = await copyBatch(dataDir, SAMPLE_2243);
  await fs.mkdir(siteDir, { recursive: true });
  const res = run(
    [
      'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--mock', '--poll-seconds', '0.1',
      '--data', path.relative(ROOT, dataDir), '--site', path.relative(ROOT, siteDir), '--no-notify', '--json',
    ],
    { timeout: 120_000 },
  );
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const rewritten = readJson(path.join(batch, 'rewritten.json'));
  assert.equal(rewritten.items.length, 30, '30건 병합');
  assert.deepEqual(rewritten.items.map((i) => i.rank), Array.from({ length: 30 }, (_, i) => i + 1));
  const parts = (await fs.readdir(batch)).filter((n) => /^rewritten\.part-\d+-\d+\.json$/.test(n));
  assert.equal(parts.length, 5, `5청크 파일: ${parts}`);

  const built = readFileSync(path.join(siteDir, 'data.js'), 'utf8');
  assert.ok(built.startsWith('window.ARCHIVE = '));
  assert.match(built, /"id": "2026-11-30_1000"/);

  const body = res.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop();
  const line = JSON.parse(body);
  assert.equal(line.status, 'ok');
  assert.deepEqual(line.stages.map((s) => s.name), ['collect', 'rewrite', 'quality', 'build']);
  assert.equal(line.stages[0].status, 'skipped');
  assert.equal(line.counts.rewritten, 30);
  assert.ok(!existsSync(path.join(dataDir, '.auto-cycle.lock')), '끝나면 락 해제');
});

await testAsync('품질 게이트 불합격은 --prune 으로 빠지고, 빌드·이력에 반영된다', async () => {
  const root = await fresh('prune');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  const batch = await copyBatch(dataDir, SAMPLE_2235);
  await fs.mkdir(siteDir, { recursive: true });
  // 2위에 게이트 불합격(자리표시자) 항목을 심는다
  writeFileSync(
    path.join(batch, 'rewritten.part-1-6.json'),
    JSON.stringify({ date: '2026-11-30', time: '22:35', part: '1-6', items: [{ rank: 2, title: '제목', titleAlt: ['a', 'b'], blocks: [{ type: 'text', text: '__REST__' }] }] }, null, 2),
    'utf8',
  );
  const res = run([
    'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--skip-rewrite', '--data', path.relative(ROOT, dataDir),
    '--site', path.relative(ROOT, siteDir), '--no-notify',
  ]);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  const part = readJson(path.join(batch, 'rewritten.part-1-6.json'));
  assert.deepEqual(part.items.map((i) => i.rank), [], '__REST__ 항목이 제거돼야 한다');
  const queue = readJson(path.join(batch, 'rewrite-queue.json'));
  assert.deepEqual(queue.ranks, [2], '재작성 큐에 남아야 한다');
  const built = readFileSync(path.join(siteDir, 'data.js'), 'utf8');
  assert.match(built, /"doneCount": 1/);
  const history = readFileSync(path.join(dataDir, 'auto-cycle-history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const quality = history[history.length - 1].stages.find((s) => s.name === 'quality');
  assert.equal(quality.detail.fail, 1);
  assert.equal(quality.detail.pruned, 1);
});

await testAsync('이력은 한 줄씩 append 되고 자식 출력으로 부풀지 않는다', async () => {
  const root = await fresh('history');
  const dataDir = path.join(root, 'data');
  const siteDir = path.join(root, 'site');
  const batch = await copyBatch(dataDir, SAMPLE_2235);
  await fs.mkdir(siteDir, { recursive: true });
  for (let i = 0; i < 2; i++) {
    const res = run([
      'auto-cycle.mjs', '--use-batch', path.relative(ROOT, batch), '--skip-rewrite', '--data', path.relative(ROOT, dataDir),
      '--site', path.relative(ROOT, siteDir), '--no-notify', '--quiet',
    ]);
    assert.equal(res.code, 0, res.stderr);
  }
  const lines = readFileSync(path.join(dataDir, 'auto-cycle-history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, `이력 줄 수 ${lines.length}`);
  for (const l of lines) {
    const row = JSON.parse(l);
    assert.ok(row.id && row.startedAt && row.finishedAt && Number.isFinite(row.durationMs), '필수 필드');
    assert.ok(l.length < 4000, `이력 한 줄이 너무 길다: ${l.length}자`);
  }
});

await testAsync('--dry-run 은 락을 잡지도, 파일을 만들지도 않는다', async () => {
  const root = await fresh('dry');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const res = run(['auto-cycle.mjs', '--dry-run', '--publish', '--retry-failed', '--data', path.relative(ROOT, dataDir)]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /collect --limit 30/);
  assert.match(res.stdout, /publish\.mjs \(Vercel\)/);
  assert.match(res.stdout, /불합격 시 1회 재작성/);
  assert.match(res.stdout, /실행하지 않았습니다/);
  assert.ok(!existsSync(path.join(dataDir, '.auto-cycle.lock')));
  assert.deepEqual(await fs.readdir(dataDir), []);
});

// ── 정리 ────────────────────────────────────────────────────────────────
await fs.rm(TMP, { recursive: true, force: true }).catch(() => {});
await fs.rm(path.join(ROOT, 'test', 'tmp'), { recursive: true, force: true }).catch(() => {});

console.log(`\n결과: ${passed} 통과 / ${failures.length} 실패`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f.name}: ${f.message}`);
  process.exit(1);
}

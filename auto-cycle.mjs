#!/usr/bin/env node
// auto-cycle.mjs — 6단계(자동 실행): 수집 → 리라이트 → 품질 게이트 → 빌드 → (배포) 한 사이클.
//
// 스케줄러(cron · 작업 스케줄러)는 이 파일 하나만 부른다.
//   node auto-cycle.mjs                     # 수집부터 빌드까지
//   node auto-cycle.mjs --publish           # 빌드 후 Vercel 배포까지
//   node auto-cycle.mjs --mock              # API 없이 파이프라인 점검
//
// 지키는 것
//   · 단일 실행 락(data/.auto-cycle.lock, O_EXCL): 이미 도는 사이클이 있으면 겹쳐 돌지 않고 즉시 끝난다.
//     락의 PID 가 정말 이 스크립트인지(명령줄) 확인한다 — PID 재사용 오판 방지. 죽은 PID·--force 면 정리.
//   · 5청크 병렬 + 이어쓰기: rewrite-batch 를 그대로 쓰고, part 파일 mtime 으로 진행을 감시한다.
//   · 무진행 감지: --stale-minutes(기본 15) 동안 새 산출이 없거나, --first-output-minutes(기본 20) 안에
//     첫 산출이 없거나, --max-minutes(기본 90)를 넘기면 프로세스 트리 전체를 죽이고 이력을 남긴다.
//   · 인증 만료(종료 코드 3)는 재시도해도 안 풀린다 → 즉시 중단 + 알림 + data/.auth-expired 플래그.
//   · 실행 이력은 data/auto-cycle-history.jsonl 에 한 줄씩 append (상태·단계·소요시간·오류·배치).
//
// 종료 코드
//   0 성공(또는 새 기사 0건) · 1 파이프라인/배포 실패 · 2 사용법 오류
//   3 인증 만료(키 갱신 필요) · 4 이미 실행 중(락) · 5 무진행/시간 초과로 중단
//
// AI 키
//   ANTHROPIC_API_KEY · OPENAI_API_KEY · GEMINI_API_KEY 중 하나면 된다(저장소 루트 .env 도 읽는다).
//   Gemini 무료 티어는 분당 요청 수가 낮아 lib/ai-client.mjs 가 요청 간격을 벌려 보낸다.
//   키가 없으면 수집 전이 아니라 리라이트 직전에 안내하고 끝낸다(새 기사 0건이면 키 없이도 0).
//
// 테스트용 훅(운영에서는 쓰지 않는다)
//   --test-hold-lock <초>     락만 잡고 대기(락 충돌 시험)
//   --test-hang-rewrite <초>  리라이트 대신 아무것도 쓰지 않는 프로세스를 띄운다(무진행 감지 시험)

import fs from 'node:fs/promises';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { buildSite } from './lib/build-site.mjs';
import { notify } from './lib/notify.mjs';
import { resolveProvider } from './lib/ai-client.mjs';
import { loadEnvFile } from './lib/env.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = path.dirname(SCRIPT);
const TZ = 'Asia/Seoul';

class UsageError extends Error {}

function parseArgs(argv) {
  const o = {
    limit: 30,
    data: 'data',
    site: 'site',
    chunkSize: 6,
    concurrency: 5,
    mock: false,
    images: false,
    model: null,
    provider: null,
    prune: true,
    retryFailed: false,
    publish: false,
    staleMinutes: 15,
    firstOutputMinutes: 30, // 첫 산출 기한(분)
    maxMinutes: 90,
    pollSeconds: 30,
    useBatch: null,
    skipRewrite: false,
    force: false,
    dryRun: false,
    quiet: false,
    json: false,
    notify: true,
    testHoldLock: null,
    testHangRewrite: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--data') o.data = argv[++i];
    else if (a === '--site') o.site = argv[++i];
    else if (a === '--chunk-size') o.chunkSize = Number(argv[++i]);
    else if (a === '--concurrency') o.concurrency = Number(argv[++i]);
    else if (a === '--mock') o.mock = true;
    else if (a === '--images') o.images = true;
    else if (a === '--model') o.model = argv[++i];
    else if (a === '--provider') o.provider = argv[++i];
    else if (a === '--prune') o.prune = true;
    else if (a === '--no-prune') o.prune = false;
    else if (a === '--retry-failed') o.retryFailed = true;
    else if (a === '--publish') o.publish = true;
    else if (a === '--stale-minutes') o.staleMinutes = Number(argv[++i]);
    else if (a === '--first-output-minutes') o.firstOutputMinutes = Number(argv[++i]);
    else if (a === '--max-minutes') o.maxMinutes = Number(argv[++i]);
    else if (a === '--poll-seconds') o.pollSeconds = Number(argv[++i]);
    else if (a === '--use-batch') o.useBatch = argv[++i];
    else if (a === '--skip-rewrite') o.skipRewrite = true;
    else if (a === '--force') o.force = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--json') o.json = true;
    else if (a === '--no-notify') o.notify = false;
    else if (a === '--test-hold-lock') o.testHoldLock = Number(argv[++i]);
    else if (a === '--test-hang-rewrite') o.testHangRewrite = Number(argv[++i]);
    else if (a === '--help' || a === '-h') return { help: true };
    else throw new UsageError(`알 수 없는 인자: ${a}`);
  }
  for (const k of ['limit', 'chunkSize', 'concurrency']) {
    if (!Number.isInteger(o[k]) || o[k] < 1) throw new UsageError(`--${k} 는 1 이상의 정수`);
  }
  for (const k of ['staleMinutes', 'maxMinutes', 'pollSeconds']) {
    if (!(Number(o[k]) > 0)) throw new UsageError(`--${k} 는 0보다 큰 수`);
  }
  if (o.firstOutputMinutes == null) o.firstOutputMinutes = o.staleMinutes;
  if (!(Number(o.firstOutputMinutes) > 0)) throw new UsageError('--first-output-minutes 는 0보다 큰 수');
  return o;
}

function kstIso(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const g = (t) => p.find((x) => x.type === t)?.value;
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}:${g('second')}+09:00`;
}

function kstDate(d = new Date()) {
  return kstIso(d).slice(0, 10);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 락 ─────────────────────────────────────────────────────────────────
function lockPayload(stage, extra = {}) {
  return (
    JSON.stringify(
      {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        stage,
        script: SCRIPT,
        cmd: process.argv.join(' '),
        host: process.env.HOSTNAME ?? null,
        ...extra,
      },
      null,
      2,
    ) + '\n'
  );
}

async function readLock(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** PID 의 실제 명령줄 — PID 재사용(옆 프로젝트의 같은 파일명) 때문에 반드시 확인한다 */
function cmdlineOf(pid) {
  try {
    if (process.platform === 'linux') {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
    }
    if (process.platform === 'darwin') {
      return spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout.trim();
    }
    const out = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
      { encoding: 'utf8' },
    );
    return String(out.stdout ?? '').trim();
  } catch {
    return '';
  }
}

/** 락을 잡고 있는 PID 가 정말 우리 auto-cycle 인가 (절대 경로 또는 파일명) */
export function isOurCycle(pid) {
  const cmd = cmdlineOf(pid);
  if (!cmd) return false; // 확인 불가 → 남의 프로세스로 본다(이중 실행보다 안전)
  const normalized = cmd.replace(/\\/g, '/');
  return normalized.includes(SCRIPT.replace(/\\/g, '/')) || /(?:^|\s|\/)(auto-cycle\.mjs)(?:\s|$)/.test(normalized);
}

/**
 * O_EXCL 로 락 획득. 묵은 락(죽은 PID·남의 PID)은 지우고 다시 시도한다.
 * @returns {Promise<{ok:boolean, holder?:object, reason?:string}>}
 */
export async function acquireLock({ lockFile, force = false, log = () => {} }) {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fh = await fs.open(lockFile, 'wx');
      await fh.writeFile(lockPayload('start'), 'utf8');
      await fh.close();
      return { ok: true };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const holder = await readLock(lockFile);
      const pid = Number(holder?.pid);
      const alive = isAlive(pid);
      const ours = alive && isOurCycle(pid);
      if (force) {
        log(`  ! --force: 기존 락을 정리합니다 (pid ${Number.isFinite(pid) ? pid : '?'}${alive ? ' · 살아 있음' : ' · 죽음'})`);
        await fs.rm(lockFile, { force: true });
        continue;
      }
      if (alive && ours) return { ok: false, holder, reason: 'busy' };
      const why = !holder ? '깨진 락 파일' : alive ? `pid ${pid} 는 우리 스크립트가 아님` : `pid ${pid} 는 이미 종료됨`;
      log(`  ! 묵은 락 정리 — ${why}`);
      await fs.rm(lockFile, { force: true });
    }
  }
  return { ok: false, reason: 'busy-unresolved' };
}

async function updateLock(lockFile, stage, extra = {}) {
  try {
    const cur = await readLock(lockFile);
    if (cur && Number(cur.pid) !== process.pid) return; // 내 락이 아니면 건드리지 않는다
    await fs.writeFile(lockFile, lockPayload(stage, { startedAt: cur?.startedAt, ...extra }), 'utf8');
  } catch {
    /* 락 갱신 실패는 치명적이지 않다 */
  }
}

async function releaseLock(lockFile) {
  try {
    const cur = await readLock(lockFile);
    if (!cur || Number(cur.pid) === process.pid) await fs.rm(lockFile, { force: true });
  } catch {
    /* ignore */
  }
}

function releaseLockSync(lockFile) {
  try {
    const cur = JSON.parse(readFileSync(lockFile, 'utf8'));
    if (Number(cur.pid) === process.pid) rmSync(lockFile, { force: true });
  } catch {
    /* ignore */
  }
}

// ── 프로세스 실행 ───────────────────────────────────────────────────────
let activeChild = null;

/** 자식 프로세스 트리 전체를 죽인다 (자식이 또 자식을 낳아도) */
export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL'); // detached 로 띄운 프로세스 그룹
    }
  } catch {
    /* 그룹이 없을 수 있다 */
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* 이미 죽음 */
  }
}

function tail(s, limit = 60_000) {
  return s.length > limit ? s.slice(-limit) : s;
}

/**
 * node 자식 실행. monitor 를 주면 진행 감시(무진행 시 kill)까지 한다.
 * @returns {Promise<{code:number|null, signal:string|null, stdout:string, stderr:string, durationMs:number, aborted?:string}>}
 */
function runNode({ args, silent = false, monitor = null, onSpawn = null }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    activeChild = child;
    if (onSpawn) onSpawn(child);

    let out = '';
    let err = '';
    let settled = false;
    let timer = null;
    let aborted = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      if (activeChild === child) activeChild = null;
      resolve({ ...res, stdout: out, stderr: err, durationMs: Date.now() - started, ...(aborted ? { aborted } : {}) });
    };

    child.stdout.on('data', (d) => {
      const s = d.toString();
      out = tail(out + s);
      if (!silent) process.stdout.write(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      err = tail(err + s);
      if (!silent) process.stderr.write(s);
    });
    child.on('error', (e) => finish({ code: null, signal: null, error: e.message }));
    child.on('close', (code, signal) => finish({ code, signal }));

    if (monitor) {
      const state = { produced: false, lastProgress: started, busy: false };
      const tick = async () => {
        if (settled || state.busy) return;
        state.busy = true;
        try {
          const now = Date.now();
          const stats = await partStats(monitor.dir);
          const fresh = stats.latest >= started;
          if (fresh) state.produced = true;
          if (stats.latest > state.lastProgress) state.lastProgress = Math.max(stats.latest, started);
          let reason = null;
          if (!state.produced && now - started > monitor.firstOutputMs) reason = 'first-output';
          else if (state.produced && now - state.lastProgress > monitor.staleMs) reason = 'stall';
          if (!reason && now - started > monitor.maxMs) reason = 'timeout';
          if (reason) {
            aborted = reason;
            monitor.log(
              `  ✗ 진행 감지: ${reason === 'first-output' ? '첫 산출 없음' : reason === 'stall' ? '무진행' : '전체 시간 초과'} ` +
                `(${Math.round((now - started) / 1000)}초 경과, 마지막 산출 ${stats.count}개) — 프로세스 트리를 종료합니다`,
            );
            killTree(child.pid);
          }
        } finally {
          state.busy = false;
        }
      };
      timer = setInterval(tick, Math.max(50, monitor.pollMs));
    }
  });
}

/** 배치 폴더의 rewritten.part-*.json 개수·최신 mtime */
async function partStats(dir) {
  let latest = 0;
  let count = 0;
  try {
    for (const n of await fs.readdir(dir)) {
      if (!/^rewritten\.part-\d+-\d+\.json$/.test(n)) continue;
      const st = await fs.stat(path.join(dir, n));
      count++;
      latest = Math.max(latest, st.mtimeMs);
    }
  } catch {
    /* 폴더가 아직 없을 수 있다 */
  }
  return { latest, count };
}

// ── 데이터 도우미 ───────────────────────────────────────────────────────
async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** data/<YYYY-MM-DD>/<HHMM[-n]>/raw.json 이 있는 폴더들 */
async function listBatchDirs(dataDir) {
  const out = new Set();
  const dates = await fs.readdir(dataDir, { withFileTypes: true }).catch(() => []);
  for (const d of dates.filter((x) => x.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(x.name))) {
    const dateDir = path.join(dataDir, d.name);
    const subs = await fs.readdir(dateDir, { withFileTypes: true }).catch(() => []);
    for (const s of subs.filter((x) => x.isDirectory() && /^\d{4}(-\d+)?$/.test(x.name))) {
      if (existsSync(path.join(dateDir, s.name, 'raw.json'))) out.add(path.join(dateDir, s.name));
    }
  }
  return out;
}

async function batchCounts(dir) {
  const raw = await readJson(path.join(dir, 'raw.json'));
  const rewritten = await readJson(path.join(dir, 'rewritten.json'));
  const counts = {
    raw: raw?.items?.length ?? 0,
    rewritten: rewritten?.items?.length ?? 0,
  };
  return { counts, raw, rewritten };
}

function rel(p) {
  const r = path.relative(ROOT, p);
  return r || '.';
}

/** 단계 결과를 이력에 남길 형태로 줄인다 (stdout/자식 객체는 버린다) */
function stageEntry(name, startedMs, r) {
  const { res, ...rest } = r;
  return {
    name,
    durationMs: Date.now() - startedMs,
    ...rest,
    ...(res ? { exitCode: res.code ?? null, ...(res.aborted ? { aborted: res.aborted } : {}) } : {}),
  };
}

// ── 단계 ───────────────────────────────────────────────────────────────
async function stageCollect({ dataDir, opt, log }) {
  const before = await listBatchDirs(dataDir);
  const args = [
    path.join(ROOT, 'collect.mjs'),
    '--limit',
    String(opt.limit),
    '--out',
    path.relative(ROOT, dataDir) || '.',
  ];
  log(`\n[1/4 수집] collect.mjs --limit ${opt.limit}`);
  const res = await runNode({ args });
  if (res.code !== 0) {
    return { status: 'failed', error: `collect 종료 코드 ${res.code ?? res.error}`, res };
  }
  const after = await listBatchDirs(dataDir);
  const fresh = [...after].filter((d) => !before.has(d)).sort();
  if (!fresh.length) return { status: 'no-new', detail: { skippedDirs: before.size }, res };
  const dir = fresh[fresh.length - 1];
  const { counts } = await batchCounts(dir);
  log(`  수집 완료: ${rel(dir)} (${counts.raw}건)`);
  return { status: 'ok', dir, detail: { batch: rel(dir), newArticles: counts.raw, newDirs: fresh.length }, res };
}

async function stageRewrite({ dir, opt, log }) {
  const args = [
    path.join(ROOT, 'lib/rewrite-batch.mjs'),
    '--dir',
    dir,
    '--chunk-size',
    String(opt.chunkSize),
    '--concurrency',
    String(opt.concurrency),
  ];
  if (opt.mock) args.push('--mock', '--no-quality');
  if (opt.images) args.push('--images');
  if (opt.model) args.push('--model', opt.model);
  if (opt.provider) args.push('--provider', opt.provider);

  const hang = opt.testHangRewrite != null;
  const runArgs = hang ? ['-e', `setTimeout(() => {}, ${Math.round(opt.testHangRewrite * 1000)})`] : args;

  log(
    `\n[2/4 리라이트] ${path.relative(ROOT, path.join(dir, 'rewritten.json'))} ` +
      `(청크 ${opt.chunkSize} · 동시 ${opt.concurrency}${opt.mock ? ' · --mock' : ''})`,
  );
  if (opt.mock) log('  --mock: 원문을 그대로 쓰는 가짜 결과 — 품질 게이트는 끄고 진행합니다');

  const res = await runNode({
    args: runArgs,
    monitor: {
      dir,
      log,
      pollMs: opt.pollSeconds * 1000,
      firstOutputMs: opt.firstOutputMinutes * 60_000,
      staleMs: opt.staleMinutes * 60_000,
      maxMs: opt.maxMinutes * 60_000,
    },
  });

  if (res.aborted) return { status: res.aborted, res };
  if (res.code === 3) return { status: 'auth-error', res };
  if (res.code === 4) return { status: 'quota-exceeded', res };
  if (res.code === null || res.code > 1) return { status: 'failed', error: `rewrite-batch 종료 코드 ${res.code ?? res.error}`, res };
  const { counts } = await batchCounts(dir);
  return {
    status: res.code === 0 ? 'ok' : 'partial',
    detail: { rewritten: counts.rewritten, raw: counts.raw },
    res,
  };
}

async function stageQuality({ dir, opt, log }) {
  const prune = opt.prune && !opt.mock;
  const runOnce = async (label) => {
    const args = [path.join(ROOT, 'lib/rewrite-quality.mjs'), '--batch', dir, '--json'];
    if (prune) args.push('--prune');
    log(`\n[3/4 품질 게이트] ${label}${prune ? ' --prune' : ' (점검만)'}`);
    const res = await runNode({ args, silent: true });
    let summary = null;
    let pruned = 0;
    if (res.code !== 2) {
      const report = await readJson(path.join(dir, 'quality-report.json'));
      summary = report?.summary ?? null;
      pruned = report?.pruned ?? 0;
    }
    if (!summary) log(`  ! 게이트 보고서를 읽지 못했습니다 (종료 코드 ${res.code ?? res.error})`);
    return { res, summary, pruned };
  };

  let first = await runOnce('rewrite-quality --batch');
  if (first.res.code === 2) return { status: 'failed', error: 'rewrite-quality 사용법/파일 오류', detail: { summary: first.summary } };

  let retried = false;
  if (opt.retryFailed && !opt.mock && !opt.skipRewrite && (first.summary?.fail ?? 0) > 0) {
    log(`  불합격 ${first.summary.fail}건 → 재작성 1회 후 다시 점검합니다 (--retry-failed)`);
    const again = await stageRewrite({ dir, opt, log });
    if (again.status === 'auth-error' || again.status === 'quota-exceeded' || again.status === 'failed') return { ...again, detail: { ...(again.detail ?? {}), retried: true } };
    retried = true;
    first = await runOnce('rewrite-quality --batch (재점검)');
  }

  const s = first.summary ?? {};
  log(
    `  게이트: 합격 ${s.pass ?? '?'} · 불합격 ${s.fail ?? '?'} · 미작성 ${s.missing ?? '?'}` +
      (first.pruned ? ` · 제거 ${first.pruned}건` : '') +
      (opt.mock ? '  (--mock: 점검만, 배포는 막지 않음)' : ''),
  );
  return {
    status: s.fail > 0 ? 'warn' : 'ok',
    detail: { pass: s.pass ?? null, fail: s.fail ?? null, missing: s.missing ?? null, pruned: first.pruned, retried },
  };
}

async function stageBuild({ dataDir, outFile, log }) {
  log(`\n[4/4 빌드] ${path.relative(ROOT, outFile)}`);
  const before = await fs.stat(outFile).catch(() => null);
  const { batches } = await buildSite({
    dataDir,
    outFile,
    log: (s) => log(`  ${s.trim()}`),
  });
  const after = await fs.stat(outFile).catch(() => null);
  const articles = batches.reduce((n, b) => n + b.items.length, 0);
  const done = batches.reduce((n, b) => n + b.doneCount, 0);
  return {
    status: 'ok',
    detail: {
      batches: batches.length,
      articles,
      rewritten: done,
      changed: before?.mtimeMs !== after?.mtimeMs,
    },
  };
}

async function stagePublish({ dataDir, siteDir, opt, log }) {
  log('\n[배포] publish.mjs --no-build');
  const args = [
    path.join(ROOT, 'publish.mjs'),
    '--data',
    path.relative(ROOT, dataDir) || '.',
    '--site',
    path.relative(ROOT, siteDir) || '.',
    '--no-build',
  ];
  const res = await runNode({ args });
  const record = await readJson(path.join(dataDir, 'last-publish.json'));
  if (res.code !== 0) return { status: 'failed', error: `publish 종료 코드 ${res.code ?? res.error}`, detail: { url: record?.url ?? null } };
  return { status: 'ok', detail: { url: record?.url ?? null, record: rel(path.join(dataDir, 'last-publish.json')) } };
}

// ── 이력 ───────────────────────────────────────────────────────────────
async function appendHistory(dataDir, line) {
  await fs.mkdir(dataDir, { recursive: true });
  await fs.appendFile(path.join(dataDir, 'auto-cycle-history.jsonl'), JSON.stringify(line) + '\n', 'utf8');
}

// ── 본체 ───────────────────────────────────────────────────────────────
async function main() {
  loadEnvFile(process.env.ENV_FILE ?? path.join(ROOT, '.env'));
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) {
    console.log(`사용: node auto-cycle.mjs [옵션]
  --publish            빌드 후 Vercel 배포까지 (publish.mjs)
  --mock               API 없이 파이프라인 점검 (리라이트는 가짜, 품질 게이트는 점검만)
  --images             원문 사진 블록 보존
  --provider NAME      리라이트 provider — anthropic · openai · gemini (기본: 설정된 키 순서)
  --model NAME         리라이트 모델 (기본 claude-opus-5 · Gemini 는 gemini-2.5-flash)
  --limit N            수집 건수 (기본 30)
  --retry-failed       품질 불합격이 있으면 재작성 1회 더
  --no-prune           게이트 불합격을 지우지 않고 보고만
  --stale-minutes 15   무진행 판정(분)
  --first-output-minutes 20  첫 산출 기한(분)
  --max-minutes 90     전체 상한(분)
  --use-batch DIR      수집을 건너뛰고 이 배치로 시작 (재시도·점검용)
  --skip-rewrite       리라이트를 건너뛰고 게이트·빌드만
  --publish            (위 참조)
  --force              살아 있는 내 락도 정리하고 시작 (중복 실행 위험)
  --dry-run            계획만 출력
  --json               결과를 JSON 한 줄로
  --no-notify          실패 알림 끄기
  테스트용: --test-hold-lock 초 · --test-hang-rewrite 초`);
    return 0;
  }

  const dataDir = path.resolve(ROOT, opt.data);
  const siteDir = path.resolve(ROOT, opt.site);
  const outFile = path.join(siteDir, 'data.js');
  const lockFile = path.join(dataDir, '.auto-cycle.lock');
  const log = opt.quiet ? () => {} : (s) => console.log(s);
  const failNotify = (title, message) => {
    if (opt.notify) notify({ title, message });
  };

  const run = {
    startedAt: kstIso(),
    mode: opt.mock ? 'mock' : 'live',
    pid: process.pid,
    lock: rel(lockFile),
    stages: [],
    batch: null,
    dir: null,
  };
  const finish = async (status, extra = {}) => {
    const line = {
      id: `${run.startedAt}#${process.pid}`,
      startedAt: run.startedAt,
      finishedAt: kstIso(),
      durationMs: Date.now() - startMs,
      status,
      mode: run.mode,
      batch: run.batch,
      dir: run.dir,
      stages: run.stages,
      ...extra,
    };
    try {
      await appendHistory(dataDir, line);
    } catch (err) {
      console.error(`  ! 이력 기록 실패: ${err.message}`);
    }
    if (opt.json) console.log(JSON.stringify(line));
    return line;
  };

  if (opt.dryRun) {
    log(`자동 사이클 계획 (--dry-run) — ${run.startedAt}`);
    log(`  데이터 ${rel(dataDir)} · 사이트 ${rel(siteDir)} · 락 ${rel(lockFile)}`);
    log(
      `  단계: ${opt.useBatch ? `수집 건너뜀(${opt.useBatch})` : `collect --limit ${opt.limit}`} → ` +
        `${opt.skipRewrite ? '리라이트 건너뜀' : 'rewrite-batch (5청크 병렬·이어쓰기)'} → ` +
        `rewrite-quality${opt.prune && !opt.mock ? ' --prune' : ' (점검만)'}${opt.retryFailed ? ' (불합격 시 1회 재작성)' : ''} → build-site` +
        `${opt.publish ? ' → publish.mjs (Vercel)' : ''}`,
    );
    log(
      `  감시: 무진행 ${opt.staleMinutes}분 · 첫 산출 ${opt.firstOutputMinutes}분 · 상한 ${opt.maxMinutes}분 · 확인 주기 ${opt.pollSeconds}초`,
    );
    if (opt.mock) log('  AI: --mock (API 를 부르지 않음)');
    else {
      const ai = resolveProvider({ provider: opt.provider, model: opt.model });
      log(
        ai.ok
          ? `  AI: ${ai.provider}/${ai.model} (${ai.provider === 'gemini' ? '무료 티어 간격 조정' : '키 확인됨'})`
          : '  AI: 키 없음 — 이대로 실행하면 리라이트 직전에 멈춥니다 (GEMINI_API_KEY 등 또는 .env)',
      );
    }
    log('  실행하지 않았습니다 (--dry-run).');
    if (opt.json) console.log(JSON.stringify({ status: 'dry-run', mode: run.mode, data: rel(dataDir), site: rel(siteDir) }));
    return 0;
  }

  const startMs = Date.now();

  // 락 (테스트: 락만 잡고 대기)
  const lock = await acquireLock({ lockFile, force: opt.force, log });
  if (!lock.ok) {
    if (lock.reason === 'busy') {
      const h = lock.holder ?? {};
      console.error(`이미 실행 중인 사이클이 있습니다 — pid ${h.pid ?? '?'} · 단계 ${h.stage ?? '?'} · 시작 ${h.startedAt ?? '?'}`);
      console.error('  겹쳐 돌지 않고 종료합니다. 정말 멈춘 것으로 보이면 --force 로 정리하세요.');
    } else {
      console.error('락을 잡지 못했습니다. data/.auto-cycle.lock 을 확인하세요.');
    }
    if (opt.json) console.log(JSON.stringify({ status: 'lock-busy', holder: lock.holder ?? null }));
    return 4;
  }
  const onSignal = () => {
    if (activeChild?.pid) killTree(activeChild.pid);
    releaseLockSync(lockFile);
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    if (opt.testHoldLock != null) {
      const cur = await readLock(lockFile);
      log(`락 보유 중 (pid ${cur.pid}) — ${opt.testHoldLock}초 대기`);
      await sleep(opt.testHoldLock * 1000);
      log('락 해제');
      return 0;
    }

    // 1) 수집
    let dir = null;
    if (opt.useBatch) {
      dir = path.resolve(ROOT, opt.useBatch);
      if (!existsSync(path.join(dir, 'raw.json'))) throw new UsageError(`--use-batch 폴더에 raw.json 이 없습니다: ${opt.useBatch}`);
      run.stages.push({ name: 'collect', status: 'skipped', durationMs: 0, detail: { batch: rel(dir) } });
      log(`\n[1/4 수집] --use-batch 로 건너뜀: ${rel(dir)}`);
    } else {
      await updateLock(lockFile, 'collect');
      const started = Date.now();
      const c = await stageCollect({ dataDir, opt, log });
      run.stages.push(stageEntry('collect', started, c));
      if (c.status === 'no-new') {
        log('  새 기사 0건 — 오늘 이미 받은 기사뿐이라 여기서 끝냅니다.');
        await finish('no-new');
        return 0;
      }
      if (c.status === 'failed') {
        await finish('failed', { errors: [c.error] });
        failNotify('자동 사이클 실패', `수집 실패 — ${c.error}`);
        return 1;
      }
      dir = c.dir;
    }

    run.dir = rel(dir);
    run.batch = `${path.basename(path.dirname(dir))}_${path.basename(dir)}`;
    await updateLock(lockFile, 'rewrite', { batch: run.batch });

    // 2) 리라이트 준비 — 시작 전에 키/모델을 확정한다.
    //    GEMINI_API_KEY 만 있어도 여기서 gemini 로 잡히고 그대로 자식에 넘긴다.
    if (!opt.mock && !opt.skipRewrite && opt.testHangRewrite == null) {
      const ai = resolveProvider({ provider: opt.provider, model: opt.model });
      if (!ai.ok) {
        console.error(`\n${ai.message}`);
        await finish('failed', { errors: ['AI API 키 없음'] });
        failNotify('자동 사이클 실패', 'AI API 키가 없습니다 — ANTHROPIC_API_KEY · OPENAI_API_KEY · GEMINI_API_KEY 또는 .env 를 확인하세요.');
        return 2;
      }
      log(`  AI: ${ai.provider}/${ai.model}`);
      opt.provider = ai.provider;
      opt.model = ai.model;
    }

    // 2) 리라이트
    if (!opt.skipRewrite) {
      const started = Date.now();
      const rw = await stageRewrite({ dir, opt, log });
      run.stages.push(stageEntry('rewrite', started, rw));
      if (rw.status === 'auth-error') {
        const flag = path.join(dataDir, '.auth-expired');
        await fs.mkdir(dataDir, { recursive: true });
        await fs.writeFile(flag, JSON.stringify({ at: kstIso(), batch: run.batch, message: '인증 오류(401/403) — 키를 갱신하세요' }, null, 2) + '\n', 'utf8');
        console.error('\n인증 오류 — 재시도로 풀리지 않습니다. 키를 갱신한 뒤 다시 실행하세요.');
        console.error(`  플래그: ${rel(flag)}`);
        await finish('auth-error', { errors: ['rewrite-batch 종료 코드 3 (인증)'] });
        failNotify('자동 사이클 중단 — 인증 만료', 'AI API 키를 갱신한 뒤 다시 실행하세요. (data/.auth-expired)');
        return 3;
      }
      if (rw.status === 'quota-exceeded') {
        console.error('\n일일 요청 한도 소진 — 내일 다시 실행하거나 유료 키를 쓰세요. (이미 끝난 청크는 이어집니다)');
        await finish('quota-exceeded', { errors: ['rewrite-batch 종료 코드 4 (일일 한도)'] });
        failNotify('자동 사이클 중단 — 일일 한도', 'AI 일일 요청 한도를 다 썼습니다. 내일 다시 실행하거나 유료 키를 쓰세요.');
        return 1;
      }
      if (rw.status === 'stalled' || rw.status === 'first-output' || rw.status === 'timeout') {
        const why = rw.status === 'stalled' ? '무진행' : rw.status === 'first-output' ? '첫 산출 없음' : '전체 시간 초과';
        await finish('stalled', { errors: [`${why} — 프로세스 트리 종료`], reason: rw.status });
        failNotify('자동 사이클 멈춤', `${why}으로 중단했습니다 (${rel(dir)}). 이미 끝난 청크는 남아 있어 다시 실행하면 이어서 갑니다.`);
        return 5;
      }
      if (rw.status === 'failed') {
        await finish('failed', { errors: [rw.error ?? '리라이트 실패'] });
        failNotify('자동 사이클 실패', rw.error ?? '리라이트 실패');
        return 1;
      }
      await fs.rm(path.join(dataDir, '.auth-expired'), { force: true });
    } else {
      run.stages.push({ name: 'rewrite', status: 'skipped', durationMs: 0 });
      log('\n[2/4 리라이트] --skip-rewrite 로 건너뜀');
    }

    // 3) 품질 게이트
    await updateLock(lockFile, 'quality', { batch: run.batch });
    const qStarted = Date.now();
    const q = await stageQuality({ dir, opt, log });
    run.stages.push(stageEntry('quality', qStarted, q));
    if (q.status === 'failed') {
      await finish('failed', { errors: [q.error ?? '품질 게이트 실패'] });
      failNotify('자동 사이클 실패', q.error ?? '품질 게이트 실패');
      return 1;
    }
    if (q.status === 'auth-error') {
      await finish('auth-error', { errors: ['재작성(재점검) 중 인증 오류'] });
      failNotify('자동 사이클 중단 — 인증 만료', 'AI API 키를 갱신한 뒤 다시 실행하세요.');
      return 3;
    }
    if (q.status === 'quota-exceeded') {
      await finish('quota-exceeded', { errors: ['재작성(재점검) 중 일일 한도 소진'] });
      failNotify('자동 사이클 중단 — 일일 한도', 'AI 일일 요청 한도를 다 썼습니다. 내일 다시 실행하거나 유료 키를 쓰세요.');
      return 1;
    }
    if (q.status === 'stalled' || q.status === 'first-output' || q.status === 'timeout') {
      await finish('stalled', { errors: [`${q.status} — 재작성 재시도 중 중단`], reason: q.status });
      failNotify('자동 사이클 멈춤', '재작성 재시도 중 진행이 멈춰 중단했습니다.');
      return 5;
    }

    // 4) 빌드 (+ 배포)
    await updateLock(lockFile, 'build', { batch: run.batch });
    const bStarted = Date.now();
    const build = await stageBuild({ dataDir, outFile, log });
    run.stages.push(stageEntry('build', bStarted, build));

    let publish = null;
    if (opt.publish) {
      await updateLock(lockFile, 'publish', { batch: run.batch });
      const pStarted = Date.now();
      publish = await stagePublish({ dataDir, siteDir, opt, log });
      run.stages.push(stageEntry('publish', pStarted, publish));
    }

    const { counts } = await batchCounts(dir);
    const line = await finish(publish?.status === 'failed' ? 'publish-failed' : 'ok', {
      counts,
      publishUrl: publish?.detail?.url ?? null,
      errors: publish?.status === 'failed' ? [publish.error] : [],
    });
    log(
      `\n사이클 끝 — ${line.status} · ${(line.durationMs / 1000).toFixed(1)}초 · ` +
        `배치 ${run.batch} (리라이트 ${counts.rewritten}/${counts.raw})` +
        (publish?.detail?.url ? ` · ${publish.detail.url}` : ''),
    );
    log(`  이력: ${rel(path.join(dataDir, 'auto-cycle-history.jsonl'))}`);
    if (line.status === 'publish-failed') {
      failNotify('배포 실패', '빌드는 끝났지만 Vercel 배포가 실패했습니다.');
      return 1;
    }
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`사용법 오류: ${err.message}`);
      await finish('failed', { errors: [err.message] });
      return 2;
    }
    console.error('자동 사이클 실패:', err.message);
    await finish('failed', { errors: [err.message] });
    failNotify('자동 사이클 실패', err.message);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await releaseLock(lockFile);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('자동 사이클 실패:', err?.message ?? err);
      process.exit(1);
    });
}
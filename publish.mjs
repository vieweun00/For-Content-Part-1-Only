#!/usr/bin/env node
// publish.mjs — 5단계(배포): data/** → site/data.js 빌드 → site/ 를 Vercel 프로덕션에 올린다.
//
// 왜 git push 가 아니라 Vercel CLI 인가
//   · 원문 기사 데이터(data/)와 빌드 산출물(site/data.js)은 저작권 때문에 저장소에 올리지 않는다(.gitignore).
//     그래서 "데이터만 커밋해서 자동배포"가 성립하지 않는다 → 빌드한 site/ 폴더를 Vercel 에 직접 업로드한다.
//   · 코드 변경은 평소처럼 git push 로 따로 나간다(데이터 배포와 기능 배포의 분리).
//
// 하는 일
//   1. lib/build-site.mjs 의 buildSite() 로 site/data.js 최신 빌드
//   2. site/vercel.json·robots.txt 점검 (noindex · no-store)
//   3. vercel --prod --yes 로 site/ 배포 (없으면 npx --yes vercel)
//   4. 결과 URL·배치 요약을 data/last-publish.json 에 기록
//
// 사용
//   node publish.mjs                     # 빌드 → 배포 → 기록
//   node publish.mjs --dry-run           # 빌드·점검만 (Vercel CLI 가 없어도 된다. 배포 안 함)
//   node publish.mjs --build-only        # data.js 빌드만
//   node publish.mjs --no-build          # 빌드는 건너뛰고 배포만
//   node publish.mjs --site site --data data
//   node publish.mjs --project fastview-content1-news      # Vercel 프로젝트 이름 지정(선택)
//   node publish.mjs --vercel /usr/local/bin/vercel   # CLI 경로 직접 지정(테스트·특이 환경)
//
// 종료 코드: 0 성공 · 1 빌드/배포 실패 · 2 사용법 오류

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildSite } from './lib/build-site.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

class UsageError extends Error {}

function parseArgs(argv) {
  const o = {
    data: 'data',
    site: 'site',
    out: null,
    dryRun: false,
    buildOnly: false,
    build: true,
    vercel: null,
    project: null,
    quiet: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data') o.data = argv[++i];
    else if (a === '--site') o.site = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--build-only') o.buildOnly = true;
    else if (a === '--no-build') o.build = false;
    else if (a === '--vercel') o.vercel = argv[++i];
    else if (a === '--project') o.project = argv[++i];
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') return { help: true };
    else throw new UsageError(`알 수 없는 인자: ${a}`);
  }
  if (!o.data) throw new UsageError('--data <폴더> 가 필요합니다');
  if (!o.site) throw new UsageError('--site <폴더> 가 필요합니다');
  return o;
}

function kstIso(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const g = (t) => p.find((x) => x.type === t)?.value;
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}:${g('second')}+09:00`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** site/vercel.json 점검 — 헤더가 빠지면 사내 기사가 검색에 노출된다 */
export async function checkVercelConfig(siteDir) {
  const file = path.join(siteDir, 'vercel.json');
  const doc = await readJson(file);
  const notes = [];
  if (!doc) return { ok: false, file, notes: ['site/vercel.json 이 없습니다'] };
  const headers = Array.isArray(doc.headers) ? doc.headers : [];
  const headerValue = (source, key) => {
    const h = headers.find((x) => x.source === source);
    return (h?.headers ?? []).find((x) => x.key.toLowerCase() === key.toLowerCase())?.value ?? null;
  };
  const robotsAll = headerValue('/(.*)', 'X-Robots-Tag') ?? headerValue('/', 'X-Robots-Tag');
  const noindexOnAll = typeof robotsAll === 'string' && /noindex/i.test(robotsAll) && /nofollow/i.test(robotsAll);
  if (!noindexOnAll) notes.push('모든 경로(/(.*))의 X-Robots-Tag: noindex, nofollow 가 없습니다');
  for (const f of ['/data.js', '/config.js']) {
    const cc = headerValue(f, 'Cache-Control');
    if (!(typeof cc === 'string' && /no-store/i.test(cc))) notes.push(`${f} 의 Cache-Control: no-store 가 없습니다`);
  }
  if (doc.cleanUrls !== true) notes.push('cleanUrls: true 가 없습니다');
  return { ok: notes.length === 0, file, notes, doc };
}

/** Vercel CLI 찾기: --vercel > VERCEL_BIN > vercel > npx --yes vercel */
export function resolveVercel(opt = {}) {
  if (opt.vercel) return { cmd: opt.vercel, baseArgs: [], source: 'option' };
  if (process.env.VERCEL_BIN) return { cmd: process.env.VERCEL_BIN, baseArgs: [], source: 'env' };
  const isWin = process.platform === 'win32';
  const probe = spawnSync(isWin ? 'vercel.cmd' : 'vercel', ['--version'], {
    encoding: 'utf8',
    timeout: 20_000,
    ...(isWin ? { shell: true } : {}), // .cmd 는 셸 없이 spawn 하면 EINVAL (Node 20.12+)
  });
  if (!probe.error && probe.status === 0) {
    return { cmd: process.platform === 'win32' ? 'vercel.cmd' : 'vercel', baseArgs: [], source: 'vercel' };
  }
  return { cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx', baseArgs: ['--yes', 'vercel'], source: 'npx' };
}

export function extractDeployUrl(text) {
  const matches = String(text ?? '').match(/https?:\/\/[a-z0-9][a-z0-9.-]*\.vercel\.app\S*/gi);
  if (!matches?.length) return null;
  return matches[matches.length - 1].replace(/[)\].,;'"]+$/, '');
}

async function listSiteFiles(siteDir) {
  try {
    return (await fs.readdir(siteDir)).filter((n) => !n.startsWith('.') && n !== 'node_modules').sort();
  } catch {
    return [];
  }
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) {
    console.log(`사용: node publish.mjs [옵션]
  --dry-run        빌드·점검만 하고 배포하지 않는다 (Vercel CLI 없어도 됨)
  --build-only     site/data.js 빌드만
  --no-build       빌드를 건너뛰고 배포만
  --data data      데이터 루트 (기본 data)
  --site site      사이트 폴더 (기본 site)
  --out site/data.js  빌드 산출물 경로 (기본 <site>/data.js)
  --project NAME   Vercel 프로젝트 이름 지정 (선택)
  --vercel PATH    Vercel CLI 경로 직접 지정 (기본: vercel → npx --yes vercel)
  --json           결과를 JSON 한 줄로`);
    return 0;
  }

  const log = opt.quiet ? () => {} : (s) => console.log(s);
  const dataDir = path.resolve(ROOT, opt.data);
  const siteDir = path.resolve(ROOT, opt.site);
  const outFile = opt.out ? path.resolve(ROOT, opt.out) : path.join(siteDir, 'data.js');
  if (!existsSync(siteDir)) throw new UsageError(`사이트 폴더가 없습니다: ${path.relative(ROOT, siteDir)}`);

  const startedAt = Date.now();
  log(`배포 — ${kstIso()}`);

  // 1) 빌드
  let built = null;
  if (opt.build) {
    built = await buildSite({ dataDir, outFile, log: opt.quiet ? () => {} : (s) => log(`  ${s.trim()}`) });
    const articles = built.batches.reduce((n, b) => n + b.items.length, 0);
    const done = built.batches.reduce((n, b) => n + b.doneCount, 0);
    log(`  빌드: ${path.relative(ROOT, outFile)} — 배치 ${built.batches.length}개 · 기사 ${articles}건 · 리라이트 ${done}건`);
  } else {
    const doc = await readJson(outFile);
    if (!doc) log(`  ! ${path.relative(ROOT, outFile)} 가 없습니다 (--no-build 는 기존 산출물을 그대로 올립니다)`);
  }

  // 2) 점검
  const cfg = await checkVercelConfig(siteDir);
  const files = await listSiteFiles(siteDir);
  const cfgFile = await fs.readFile(path.join(siteDir, 'config.js'), 'utf8').catch(() => '');
  const configEmpty = !/supabaseUrl\s*:\s*["'][^"']+["']/.test(cfgFile);
  log(`  배포 대상: ${path.relative(ROOT, siteDir)}/ (${files.join(', ') || '비어 있음'})`);
  log(`  점검: ${cfg.ok ? 'vercel.json 헤더 정상 (noindex 전체 · data.js/config.js no-store)' : `⚠ ${cfg.notes.join(' / ')}`}`);
  if (!existsSync(path.join(siteDir, 'robots.txt'))) log('  ! site/robots.txt 가 없습니다 (검색 차단 권장)');
  if (configEmpty) log('  ⚠ site/config.js 가 비어 있습니다 — 로컬 미리보기 모드로 배포되어 로그인 게이트가 없습니다.');

  const summary = {
    mode: opt.dryRun ? 'dry-run' : opt.buildOnly ? 'build-only' : 'vercel',
    site: path.relative(ROOT, siteDir),
    out: path.relative(ROOT, outFile),
    generatedAt: kstIso(),
    batches: (built?.batches ?? []).map((b) => ({ id: b.id, count: b.count, doneCount: b.doneCount })),
    files,
    vercelConfigOk: cfg.ok,
    configEmpty,
  };

  if (opt.dryRun || opt.buildOnly) {
    if (opt.dryRun) {
      const v = resolveVercel(opt);
      log(`  Vercel CLI: ${v.source === 'option' ? v.cmd : v.source === 'env' ? `VERCEL_BIN=${v.cmd}` : v.source === 'vercel' ? '설치됨 (vercel)' : '없음 → 실제 배포 시 npx --yes vercel 사용'}`);
      log('  실행하지 않았습니다 (--dry-run). 실제 배포: node publish.mjs');
    } else {
      log('  빌드만 했습니다 (--build-only). 실제 배포: node publish.mjs');
    }
    if (opt.json) console.log(JSON.stringify({ ok: true, ...summary }));
    return 0;
  }

  // 3) 배포
  const v = resolveVercel(opt);
  const args = [...v.baseArgs, '--prod', '--yes'];
  if (opt.project) args.push('--name', opt.project);
  if (process.env.VERCEL_TOKEN && !args.includes('--token')) args.push('--token', process.env.VERCEL_TOKEN);
  log(`  실행: ${[v.cmd, ...args].join(' ')}   (cwd ${path.relative(ROOT, siteDir)}/)`);

  const res = spawnSync(v.cmd, args, {
    cwd: siteDir,
    encoding: 'utf8',
    timeout: 10 * 60_000,
    env: { ...process.env, VERCEL_TELEMETRY_DISABLED: '1' },
    ...(process.platform === 'win32' ? { shell: true } : {}), // vercel.cmd·npx.cmd 는 셸이 필요하다
  });
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  if (!opt.quiet) {
    for (const line of `${stdout}${stderr}`.split('\n').filter(Boolean).slice(-40)) log(`  | ${line}`);
  }
  if (res.error || res.status !== 0) {
    const reason = res.error?.message ?? `종료 코드 ${res.status}`;
    console.error(`배포 실패: ${reason}`);
    if (res.error?.code === 'ENOENT' || /not found/i.test(reason)) {
      console.error('  Vercel CLI 를 찾지 못했습니다. `npm i -g vercel` 로 설치하거나 `npx vercel login` 후 다시 실행하세요.');
    }
    if (opt.json) console.log(JSON.stringify({ ok: false, ...summary, error: reason }));
    return 1;
  }

  const url = extractDeployUrl(`${stdout}\n${stderr}`);
  const record = {
    deployedAt: kstIso(),
    url,
    ...summary,
    durationMs: Date.now() - startedAt,
    vercel: { cmd: v.cmd, source: v.source },
  };
  const recordFile = path.join(dataDir, 'last-publish.json');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(recordFile, JSON.stringify(record, null, 2) + '\n', 'utf8');
  log(`  배포 완료: ${url ?? '(URL 을 출력에서 찾지 못했습니다 — Vercel 대시보드 확인)'}`);
  log(`  기록: ${path.relative(ROOT, recordFile)}`);
  if (opt.json) console.log(JSON.stringify({ ok: true, ...record }));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      if (err instanceof UsageError) {
        console.error(`사용법 오류: ${err.message}`);
        process.exit(2);
      }
      console.error('배포 실패:', err.message);
      process.exit(1);
    });
}

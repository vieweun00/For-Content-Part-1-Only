#!/usr/bin/env node
// 리라이트 배치 — 5청크 병렬 실행 + 이어쓰기(resume) (스펙 4장 2단계)
//
// 하는 일
//   1. raw.json 의 30건을 6건씩 5청크(1-6 / 7-12 / 13-18 / 19-24 / 25-30)로 쪼갠다.
//   2. 청크는 서로 독립으로 병렬 실행되고, 각자 자기 결과를 rewritten.part-<시작>-<끝>.json 에 쓴다.
//      (병렬로 같은 rewritten.json 을 쓰면 서로 덮어쓴다 — 병합은 마지막에 한 번만)
//   3. 항목 하나가 끝날 때마다 part 파일을 갱신한다 → 도중에 죽어도 mtime 으로 진행이 보이고 살릴 수 있다.
//   4. 이어쓰기: 이미 있는 rewritten.json + rewritten.part-*.json 을 읽어, 빠진 랭크와
//      품질 게이트 불합격 랭크만 다시 만들고 나머지는 손대지 않는다.
//   5. 마지막에 한 번 병합해 rewritten.json 을 쓴다. 품질 게이트 불합격 항목은 최종본에서 뺀다(재작성 큐).
//
// AI 호출
//   ANTHROPIC_API_KEY · OPENAI_API_KEY · GEMINI_API_KEY 로 실제 API 를 부른다(REWRITE_MODEL 로 모델 지정).
//   여러 키가 있으면 ANTHROPIC → OPENAI → GEMINI 순. Gemini 는 --provider gemini.
//   저장소 루트의 .env 도 읽는다. 키가 없으면 안내와 함께 종료한다.
//   파이프라인만 시험하려면 --mock (+ --no-quality).
//
// 사용
//   node lib/rewrite-batch.mjs --dir data/2026-12-01/0030
//   node lib/rewrite-batch.mjs --dir data/2026-12-01/0030 --only 1-6        # 한 청크만
//   node lib/rewrite-batch.mjs --dir data/2026-12-01/0030 --images          # 원문 사진 보존
//   node lib/rewrite-batch.mjs --dir data/2026-12-01/0030 --dry-run         # 계획만 출력
//   node lib/rewrite-batch.mjs --dir data/2026-12-01/0030 --mock --no-quality
//   node lib/rewrite-batch.mjs --dir ... --force                            # 완료분도 다시

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkItem, loadBatch } from './rewrite-quality.mjs';
import { resolveProvider, callModel, AuthError, QuotaExceededError } from './ai-client.mjs';
import { loadEnvFile } from './env.mjs';
import { buildRewritePrompt, buildRepairPrompt, parseRewriteOutput, mergeOriginalImages } from './rewrite-prompt.mjs';
import { mockRewrite } from './mock-rewrite.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULES_FILE = path.join(ROOT, 'rewrite', 'RULES.md');

class UsageError extends Error {}

function parseArgs(argv) {
  const o = {
    dir: null,
    chunkSize: 6,
    concurrency: 5,
    mock: false,
    provider: null,
    model: null,
    images: false,
    quality: true,
    repair: 1,
    only: null,
    force: false,
    dryRun: false,
    quiet: false,
    crashOnRank: null,
    maxItems: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') o.dir = argv[++i];
    else if (a === '--chunk-size') o.chunkSize = Number(argv[++i]);
    else if (a === '--concurrency') o.concurrency = Number(argv[++i]);
    else if (a === '--mock') o.mock = true;
    else if (a === '--provider') o.provider = argv[++i];
    else if (a === '--model') o.model = argv[++i];
    else if (a === '--images') o.images = true;
    else if (a === '--no-quality') o.quality = false;
    else if (a === '--repair') o.repair = Number(argv[++i]);
    else if (a === '--only') o.only = argv[++i];
    else if (a === '--force') o.force = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--crash-on-rank') o.crashOnRank = Number(argv[++i]); // 테스트용: 그 랭크에서 중단
    else if (a === '--max-items') o.maxItems = Number(argv[++i]);
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--help' || a === '-h') return { help: true };
    else throw new UsageError(`알 수 없는 인자: ${a}`);
  }
  if (!o.dir) throw new UsageError('--dir <data/YYYY-MM-DD/HHMM> 이 필요합니다');
  if (!Number.isInteger(o.chunkSize) || o.chunkSize < 1) throw new UsageError('--chunk-size 는 1 이상의 정수');
  if (!Number.isInteger(o.concurrency) || o.concurrency < 1) throw new UsageError('--concurrency 는 1 이상의 정수');
  return o;
}

/** 30건 + 청크 6 → [{start:1,end:6,ranks:[1..6]}, …] */
export function planChunks(ranks, chunkSize = 6) {
  const windows = new Map();
  for (const rank of ranks) {
    const start = Math.floor((rank - 1) / chunkSize) * chunkSize + 1;
    const end = start + chunkSize - 1;
    const key = `${start}-${end}`;
    if (!windows.has(key)) windows.set(key, { start, end, key, ranks: [] });
    windows.get(key).ranks.push(rank);
  }
  const out = [...windows.values()].sort((a, b) => a.start - b.start);
  for (const w of out) w.ranks.sort((a, b) => a - b);
  return out;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
}

function fmtDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 항목 1건 리라이트 (+ 품질 게이트 자기 점검, 불합격 시 --repair 회 재작성)
 * @returns {Promise<{ok:boolean, item?:object, text?:string, report?:object, error?:string}>}
 */
export async function rewriteOneItem({ rawItem, ctx }) {
  const { rulesText, conn, qualityOpts, opt, dir, outFile, rawFile, tag } = ctx;
  const promptCtx = {
    rulesText,
    item: rawItem,
    date: ctx.date,
    time: ctx.time,
    outPath: path.relative(ROOT, outFile),
    rawPath: path.relative(ROOT, rawFile),
    images: opt.images,
  };

  const runOnce = async (prompt) => {
    const started = Date.now();
    const text = opt.mock ? null : await callModel(conn, { prompt, log: ctx.log });
    const item = opt.mock ? mockRewrite(rawItem, { images: opt.images }) : parseRewriteOutput(text, rawItem);
    const merged = opt.images ? mergeOriginalImages(rawItem, item) : item;
    const report = opt.quality ? checkItem(rawItem, merged, qualityOpts) : null;
    return { item: merged, text, report, ms: Date.now() - started };
  };

  let attempt = await runOnce(buildRewritePrompt(promptCtx));
  let repairs = 0;
  while (opt.quality && attempt.report && !attempt.report.pass && repairs < opt.repair && !opt.mock) {
    repairs++;
    ctx.log(`${tag} ${rawItem.rank}위 불합격 → 재작성 ${repairs}/${opt.repair} (${attempt.report.failures.map((f) => f.code).join(', ')})`);
    attempt = await runOnce(
      buildRepairPrompt({
        ...promptCtx,
        previous: attempt.item,
        report: attempt.report,
      }),
    );
  }
  return {
    ok: !attempt.report || attempt.report.pass,
    item: attempt.item,
    report: attempt.report,
    ms: attempt.ms,
  };
}

function statusLine(chunkKey, rank, res) {
  if (res.error) return `  [${chunkKey}] ${rank}위 ✗ ${res.error.slice(0, 160)}`;
  const r = res.report;
  if (!r) return `  [${chunkKey}] ${rank}위 ✓ (게이트 생략) ${fmtDuration(res.ms)}`;
  const m = r.metrics;
  return (
    `  [${chunkKey}] ${rank}위 ${r.pass ? '✓' : '✗'} ` +
    `유사도 ${m.similarity.toFixed(2)} · 분량 ${(m.lengthRatio * 100).toFixed(0)}% · ` +
    `문단 ${m.paragraphs.orig}→${m.paragraphs.out} · 금지어 신규 ${m.banned.newTotal} ` +
    `${fmtDuration(res.ms)}` +
    (r.pass ? '' : `\n        ${r.failures.map((f) => f.code).join(', ')}`)
  );
}

async function runChunk({ chunk, rawByRank, ctx, rawDoc }) {
  const { dir, opt, log } = ctx;
  const partFile = path.join(dir, `rewritten.part-${chunk.start}-${chunk.end}.json`);
  const tag = `[${chunk.key}]`;

  // 같은 청크의 기존 결과는 살린다(이어쓰기)
  let part = { date: rawDoc.date ?? null, time: rawDoc.time ?? null, part: chunk.key, items: [] };
  if (await exists(partFile)) {
    try {
      const prev = await readJson(partFile);
      part = { ...prev, part: chunk.key, items: Array.isArray(prev.items) ? prev.items : [] };
    } catch (err) {
      log(`${tag} 기존 part 파일을 읽지 못해 새로 씁니다: ${err.message}`);
    }
  }

  const stats = { chunk: chunk.key, done: [], failed: [], skipped: [] };
  for (const rank of chunk.ranks) {
    if (opt.crashOnRank === rank) {
      // 테스트용: 이 청크만 도중에 멈춘 것으로 한다(이미 쓴 part 는 남는다)
      stats.failed.push({ rank, error: '테스트용 중단(--crash-on-rank)' });
      log(`  ${tag} 테스트용 중단 — ${rank}위부터 처리하지 않고 이 청크를 멈춥니다`);
      break;
    }
    const rawItem = rawByRank.get(rank);
    if (!rawItem) {
      stats.skipped.push(rank);
      continue;
    }
    try {
      const res = await rewriteOneItem({ rawItem, ctx: { ...ctx, tag } });
      log(statusLine(chunk.key, rank, res));
      if (!res.ok) {
        stats.failed.push({ rank, failures: res.report?.failures?.map((f) => f.code) ?? [] });
        continue; // 불합격은 part 에 쓰지 않는다 → 다음 시도가 다시 채운다
      }
      part.items = part.items.filter((it) => Number(it.rank) !== rank);
      part.items.push(res.item);
      part.items.sort((a, b) => Number(a.rank) - Number(b.rank));
      part.updatedAt = new Date().toISOString();
      await writeJsonAtomic(partFile, part);
      stats.done.push(rank);
    } catch (err) {
      // 인증 만료·일일 한도는 재시도로 안 풀린다 — 즉시 전체 중단
      if (err instanceof AuthError || err instanceof QuotaExceededError) throw err;
      stats.failed.push({ rank, error: err.message });
      log(statusLine(chunk.key, rank, { error: err.message }));
    }
  }
  return stats;
}

/**
 * 이번 실행에서 다시 만들 랭크를 고른다.
 *  · 결과가 없는 랭크
 *  · 품질 게이트 불합격 랭크 (quality=true)
 *  · --force 면 전부
 * @param {{rawDoc:object, byRank:Map<number,{item:object}>, quality?:boolean, force?:boolean, opts?:object}} p
 * @returns {{pending:number[], already:number[]}}
 */
export function computePending({ rawDoc, byRank, quality = true, force = false, opts = {} }) {
  const pending = [];
  const already = [];
  const ranks = [...new Set((rawDoc.items ?? []).map((it) => Number(it.rank)))].sort((a, b) => a - b);
  for (const rank of ranks) {
    const hit = byRank.get(rank);
    if (force || !hit) {
      pending.push(rank);
      continue;
    }
    if (quality) {
      const rawItem = (rawDoc.items ?? []).find((it) => Number(it.rank) === rank);
      const rep = checkItem(rawItem, hit.item, opts);
      if (!rep.pass) {
        pending.push(rank);
        continue;
      }
    }
    already.push(rank);
  }
  return { pending, already };
}

/** part 파일들 + 기존 rewritten.json → rewritten.json (품질 게이트 불합격은 제외) */
async function mergeParts({ dir, rawDoc, rawByRank, qualityOpts, qualityOn, log }) {
  const finalFile = path.join(dir, 'rewritten.json');
  const map = new Map();
  if (await exists(finalFile)) {
    const prev = await readJson(finalFile);
    for (const it of prev.items ?? []) map.set(Number(it.rank), it);
  }
  const names = (await fs.readdir(dir)).filter((n) => /^rewritten\.part-\d+-\d+\.json$/.test(n)).sort();
  for (const n of names) {
    const part = await readJson(path.join(dir, n));
    for (const it of part.items ?? []) map.set(Number(it.rank), it); // part 가 더 최신
  }

  const kept = [];
  const excluded = [];
  const missing = [];
  for (const rawItem of rawDoc.items ?? []) {
    const rank = Number(rawItem.rank);
    const item = map.get(rank);
    if (!item) {
      missing.push(rank);
      continue;
    }
    if (qualityOn) {
      const rep = checkItem(rawItem, item, qualityOpts);
      if (!rep.pass) {
        excluded.push({ rank, failures: rep.failures.map((f) => f.code) });
        continue;
      }
    }
    kept.push(item);
  }

  await writeJsonAtomic(finalFile, {
    date: rawDoc.date ?? null,
    time: rawDoc.time ?? null,
    items: kept.sort((a, b) => Number(a.rank) - Number(b.rank)),
    mergedAt: new Date().toISOString(),
  });
  log(
    `병합: rewritten.json ← part ${names.length}개 · 유지 ${kept.length}건` +
      (excluded.length ? ` · 게이트 불합격 제외 ${excluded.map((e) => e.rank).join(',')}` : '') +
      (missing.length ? ` · 미작성 ${missing.join(',')}` : ''),
  );
  return { kept, excluded, missing, parts: names };
}

async function main() {
  loadEnvFile(process.env.ENV_FILE ?? path.join(ROOT, '.env'));
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) {
    console.log(`사용: node lib/rewrite-batch.mjs --dir data/YYYY-MM-DD/HHMM [옵션]
  --chunk-size 6      청크 크기 (기본 6 → 30건이면 5청크)
  --concurrency 5     동시에 돌릴 청크 수
  --only 1-6          지정한 청크만 실행
  --images            원문 사진 블록(src·캡션 크레딧) 보존
  --no-quality        품질 게이트 생략 (--mock 파이프라인 시험용)
  --repair 1          게이트 불합격 시 재작성 횟수
  --force             이미 완료된 랭크도 다시
  --dry-run           계획만 출력
  --provider NAME     anthropic · openai · gemini (기본: 설정된 키 순서)
  --model NAME        모델명 (Gemini 기본 gemini-2.5-flash)
  --mock              API 없이 가짜 결과로 파이프라인 점검`);
    return 0;
  }

  const dir = path.resolve(ROOT, opt.dir);
  const rawFile = path.join(dir, 'raw.json');
  if (!(await exists(rawFile))) throw new UsageError(`${path.relative(ROOT, rawFile)} 이 없습니다. 먼저 collect.mjs 를 실행하세요.`);

  const log = opt.quiet ? () => {} : (s) => console.log(s);
  const rawDoc = await readJson(rawFile);
  const rulesText = await fs.readFile(RULES_FILE, 'utf8');
  const rawByRank = new Map((rawDoc.items ?? []).map((it) => [Number(it.rank), it]));

  let conn = null;
  if (!opt.mock) {
    const resolved = resolveProvider({ provider: opt.provider, model: opt.model });
    if (!resolved.ok) {
      console.error(resolved.message);
      return 2;
    }
    conn = resolved;
  }

  const { byRank } = await loadBatch(dir);
  const qualityOpts = {};
  const { pending, already } = computePending({
    rawDoc,
    byRank,
    quality: opt.quality,
    force: opt.force,
    opts: qualityOpts,
  });

  const planned = planChunks(pending, opt.chunkSize);
  const chunks = planned.filter((c) => !opt.only || c.key === opt.only);
  const limited = opt.maxItems ? chunks.map((c) => ({ ...c, ranks: c.ranks.slice(0, opt.maxItems) })) : chunks;

  log(`리라이트 배치 — ${path.relative(ROOT, dir)}`);
  log(
    `  모드: ${opt.mock ? '--mock (가짜 결과)' : `${conn.provider}/${conn.model}`} · ` +
      `품질 게이트 ${opt.quality ? '켜짐' : '꺼짐'} · 원문 ${rawByRank.size}건 · 이미 완료/합격 ${already.length}건 · 이번 대상 ${pending.length}건`,
  );
  log(
    `  청크: ${limited.map((c) => `${c.key}(${c.ranks.join(',')})`).join(' / ') || '(없음)'}` +
      ` · 동시 ${Math.min(opt.concurrency, limited.length || 0)}개`,
  );

  if (opt.only && planned.length && !chunks.length) {
    console.error(`  --only ${opt.only} 에 해당하는 대기 랭크가 없습니다. 대기 청크: ${planned.map((c) => c.key).join(', ')}`);
    return 2;
  }
  if (!limited.length) {
    log('  이번에 처리할 랭크가 없습니다 (모두 완료). 병합만 다시 합니다.');
  }

  if (opt.dryRun) {
    log('  --dry-run: 실행하지 않습니다.');
    return 0;
  }

  const startedAt = new Date().toISOString();
  let mergeAfterAuth = null;
  let fatalQuota = null;
  const ctx = {
    rulesText,
    conn,
    qualityOpts,
    opt,
    dir,
    rawFile,
    outFile: 'rewritten.part-…json',
    date: rawDoc.date,
    time: rawDoc.time,
    log,
  };

  // 청크 병렬 실행 (동시 수 제한)
  const results = [];
  const queue = [...limited];
  const runners = Array.from({ length: Math.min(opt.concurrency, queue.length) }, async () => {
    while (queue.length) {
      const chunk = queue.shift();
      const partFile = path.join(dir, `rewritten.part-${chunk.start}-${chunk.end}.json`);
      try {
        results.push(
          await runChunk({
            chunk,
            rawByRank,
            rawDoc,
            ctx: { ...ctx, outFile: partFile },
          }),
        );
      } catch (err) {
        if (err instanceof AuthError || err instanceof QuotaExceededError) throw err;
        // 테스트용 중단(--crash-on-rank) 또는 청크 단위 예외 — 다른 청크는 계속 간다
        results.push({ chunk: chunk.key, done: [], failed: chunk.ranks.map((rank) => ({ rank, error: err.message })), crashed: true });
        log(`  [${chunk.key}] 중단: ${err.message}`);
      }
    }
  });

  try {
    await Promise.all(runners);
  } catch (err) {
    if (err instanceof AuthError) {
      log(`\n인증 오류로 중단합니다: ${err.message}`);
      mergeAfterAuth = err;
    } else if (err instanceof QuotaExceededError) {
      log(`\n일일 한도로 중단합니다: ${err.message}`);
      fatalQuota = err;
    } else throw err;
  }

  // 하나가 인증 오류로 죽어도 이미 끝난 part 는 남는다 — 병합은 진행
  const merge = await mergeParts({ dir, rawDoc, rawByRank, qualityOpts, qualityOn: opt.quality, log });
  const done = results.flatMap((r) => r.done);
  const failed = results.flatMap((r) => r.failed);
  await writeJsonAtomic(path.join(dir, 'rewrite-last-run.json'), {
    startedAt,
    finishedAt: new Date().toISOString(),
    mode: opt.mock ? 'mock' : `${conn?.provider}/${conn?.model}`,
    qualityGate: opt.quality,
    images: opt.images,
    pending,
    chunks: limited.map((c) => c.key),
    generated: done.sort((a, b) => a - b),
    failed,
    merge: { kept: merge.kept.length, excluded: merge.excluded, missing: merge.missing, parts: merge.parts },
  });

  log(
    `\n이번 실행: 생성 ${done.length}건 · 실패 ${failed.length}건 · 병합 후 ${merge.kept.length}/${rawByRank.size}건` +
      (merge.missing.length ? ` · 남은 랭크 ${merge.missing.join(',')}` : ''),
  );
  if (mergeAfterAuth) {
    console.error('인증 오류 — 키를 갱신한 뒤 다시 실행하세요 (재시도해도 풀리지 않습니다).');
    return 3;
  }
  if (fatalQuota) {
    console.error('일일 요청 한도 소진 — 내일 다시 실행하거나 유료 키를 쓰세요 (이미 끝난 청크는 남아 있어 이어집니다).');
    return 4;
  }
  return failed.length + merge.excluded.length + merge.missing.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      if (err instanceof UsageError) {
        console.error(`사용법 오류: ${err.message}`);
        process.exit(2);
      }
      console.error('리라이트 배치 실패:', err.message);
      process.exit(2);
    });
}

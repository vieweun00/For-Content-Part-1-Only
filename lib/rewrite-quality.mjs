#!/usr/bin/env node
// 품질 게이트 — 리라이트 결과를 기계로 판정한다. (스펙 4장 3단계)
//
// 판정 항목
//   1. 유사도      인용문·사진 크레딧을 뺀 원문↔결과 문자 2-gram Jaccard. > 0.5 불합격 (목표 <= 0.45)
//   2. 분량        원문 글자 수(공백 제외)의 50% 미만이면 불합격
//   3. 자리표시자  __REST__, TODO, [확인 필요], 빈 블록, 2문장 요약 등
//   4. 문단구조    문단 개수·경계가 원문과 1:1로 대응하면 불합격 (재편 성공 여부)
//   5. 문체        RULES.md (가)(나)(다) 금지 표현이 "원문에 없다가 새로" 2개 이상 생기면 불합격
//   6. 인용문 보존 원문의 따옴표 인용문이 결과에 그대로 들어 있는지 (따옴표 종류 변경은 경고)
//   + 경고: 사진 크레딧 누락, 대안 제목 부족, 이미지 블록 소실
//
// 사용
//   node lib/rewrite-quality.mjs --file data/2026-12-01/0030/rewritten.json --raw data/2026-12-01/0030/raw.json
//   node lib/rewrite-quality.mjs --file data/2026-12-01/0030/rewritten.part-1-6.json --raw data/2026-12-01/0030/raw.json
//   node lib/rewrite-quality.mjs --batch data/2026-12-01/0030
//   node lib/rewrite-quality.mjs --batch data/2026-12-01/0030 --prune      # 불합격 항목을 파일에서 제거
//   node lib/rewrite-quality.mjs --batch ... --json                        # 기계용 결과(JSON)
//
// 종료 코드: 0 = 불합격 없음, 1 = 불합격 있음, 2 = 사용법/파일 오류
//
// --prune 은 불합격 항목을 해당 파일에서 지우고 같은 폴더의 rewrite-queue.json 에 재작성 대기 랭크를
// 남긴다. 지운 자리는 다음 rewrite-batch 실행이 "빠진 랭크"로 보고 채운다.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractQuotes,
  extractCredits,
  textSimilarity,
  itemText,
  paragraphs,
  nonSpaceLen,
  paragraphAlignment,
} from './text-metrics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULTS = Object.freeze({
  maxSimilarity: 0.5, // 초과하면 불합격
  targetSimilarity: 0.45, // 넘으면 경고(목표 초과)
  minLengthRatio: 0.5, // 미만이면 불합격
  maxNewBanned: 2, // 신규 금지 표현이 이 수 이상이면 불합격
  paragraphAlignRatio: 0.7, // 문단 개수가 같을 때 이 비율 이상 1:1 대응이면 불합격
  minParasForStructure: 3, // 문단 대응 검사를 적용할 최소 문단 수
  minSummaryParas: 3, // 결과 문단이 이 수 이하 + 원문이 4문단 이상이면 '2문장 요약'으로 본다
});

// ── 금지 표현 (RULES.md 문체 규칙 전부) ──────────────────────────────────
export const BANNED_PATTERNS = [
  // (가) 추측·해석 표현
  { group: '가', name: '대목', re: /대목/g },
  { group: '가', name: '셈이다', re: /셈이다/g },
  { group: '가', name: '~해 보인다/보였다', re: /해\s*보(?:인다|였다)/g },
  { group: '가', name: '~듯하다/듯한', re: /듯(?:하다|한)/g },
  { group: '가', name: '짐작', re: /짐작/g },
  { group: '가', name: '풀이·분석·관측·전망·해석된다', re: /(?:풀이|분석|관측|전망|해석)\s*된다/g },
  { group: '가', name: '여겨진다·느껴진다·읽힌다·엿보인다', re: /(?:여겨|느껴)진다|읽힌다|엿보인다/g },

  // (나) 상투적 감상·평가
  { group: '나', name: '시선·눈길이 쏠린다', re: /(?:시선|눈길)(?:이|은|도)?\s*쏠(?:린다|렸다|리고)/g },
  { group: '나', name: '시선·눈길을 사로잡다·붙들다', re: /(?:시선|눈길)(?:을|를)?\s*(?:사로잡|붙들)/g },
  { group: '나', name: '화제의 중심', re: /화제의?\s*중심/g },
  { group: '나', name: '존재감을 뽐내다·과시·자랑', re: /존재감(?:을|를)?\s*(?:뽐내|과시|자랑)/g },
  {
    group: '나',
    name: '웃음·감동·감탄을 안겼다·선사·자아냈다',
    re: /(?:웃음|감동|감탄)(?:을|를)?\s*(?:안겼|안기|선사|자아냈|자아내)/g,
  },
  { group: '나', name: '물씬', re: /물씬/g },
  { group: '나', name: '한껏', re: /한껏/g },

  // (다) 피처·칼럼 문형
  { group: '다', name: '반전 구문 "정작 ~은 A가 아니라 B"', re: /정작[^.!?\n]{0,60}아니라/g },
  { group: '다', name: '해설 구문 "~배경에는 ~가 자리한다"', re: /배경에는[^.!?\n]{0,60}자리(?:한다|하고 있다)/g },
  {
    group: '다',
    name: '전망 마무리 "~내디딜지 시선이 쏠린다"',
    re: /(?:걸음|행보|발걸음)(?:을|를)?\s*내디딜지[^.!?\n]{0,60}(?:쏠린다|주목된다)/g,
  },
];

// ── 자리표시자 ───────────────────────────────────────────────────────────
export const PLACEHOLDER_PATTERNS = [
  { name: '__REST__', re: /__REST__/ },
  { name: 'TODO', re: /\bTODO\b/ },
  { name: 'TBD/FIXME', re: /\b(?:TBD|FIXME)\b/ },
  { name: '[확인 필요]', re: /\[\s*확인\s*필요\s*\]/ },
  { name: '(확인 필요)', re: /\(\s*확인\s*필요\s*\)/ },
  { name: '이하 생략/중략', re: /이하\s*생략|\(\s*생략\s*\)|…\s*생략|중략/ },
  { name: '프롬프트 템플릿 잔여', re: /여기에\s*기사\s*제목과\s*본문을/ },
  { name: '머리표 잔여(#제목/#본문)', re: /#+\s*(?:제목|본문|TITLE|BODY)\b/i },
  { name: 'Lorem ipsum', re: /lorem ipsum/i },
  { name: '중괄호 변수', re: /\{\{[^}]{0,40}\}\}/ },
];

/** 같은 문자열이 여러 패턴에 걸려도 한 번만 세도록 매치 문자열 기준으로 집계 */
function countPatterns(text, patterns) {
  const counts = new Map(); // match 문자열 → 횟수
  for (const p of patterns) {
    const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g');
    for (const m of String(text ?? '').matchAll(re)) {
      const key = m[0].replace(/\s+/g, ' ').trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/** 원문에 없던 금지 표현만 센다 (원래 그렇게 쓴 원문을 벌하지 않기 위해) */
export function newBannedExpressions(origText, outText) {
  const before = countPatterns(origText, BANNED_PATTERNS);
  const after = countPatterns(outText, BANNED_PATTERNS);
  const additions = [];
  let newTotal = 0;
  for (const [phrase, n] of after) {
    const prev = before.get(phrase) ?? 0;
    if (n > prev) {
      additions.push({ phrase, before: prev, after: n, added: n - prev });
      newTotal += n - prev;
    }
  }
  additions.sort((a, b) => b.added - a.added);
  return { newTotal, additions };
}

function findPlaceholders(outItem) {
  const hits = [];
  const blocks = outItem?.blocks ?? [];
  if (!String(outItem?.title ?? '').trim()) hits.push({ name: '빈 제목', where: 'title' });
  blocks.forEach((b, i) => {
    if (b?.type === 'text') {
      if (!String(b.text ?? '').trim()) hits.push({ name: '빈 블록', where: `blocks[${i}]` });
    } else if (b?.type !== 'image') {
      hits.push({ name: `알 수 없는 블록 형식(${b?.type ?? '없음'})`, where: `blocks[${i}]` });
    }
  });
  const full = [outItem?.title ?? '', itemText(outItem)].join('\n');
  for (const p of PLACEHOLDER_PATTERNS) {
    if (p.re.test(full)) hits.push({ name: p.name, where: '본문' });
  }
  return hits;
}

/**
 * 항목 1건 판정.
 * @param {object} rawItem raw.json 의 항목 {rank,title,blocks}
 * @param {object} outItem rewritten 항목 {rank,title,titleAlt,blocks}
 * @param {object} [opts] DEFAULTS 덮어쓰기
 */
export function checkItem(rawItem, outItem, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const failures = [];
  const warnings = [];

  const origBody = itemText(rawItem);
  const outBody = itemText(outItem);
  const origTitle = String(rawItem?.title ?? '');
  const outTitle = String(outItem?.title ?? '');

  // 1) 유사도 ─ 인용문·사진 크레딧 제외
  const similarity = textSimilarity(origBody, outBody);
  if (similarity > o.maxSimilarity) {
    failures.push({
      code: 'similarity',
      message: `유사도 ${similarity.toFixed(3)} > ${o.maxSimilarity} (원문과 너무 비슷함)`,
    });
  } else if (similarity > o.targetSimilarity) {
    warnings.push({
      code: 'similarity_target',
      message: `유사도 ${similarity.toFixed(3)} — 목표 ${o.targetSimilarity} 초과(합격선 ${o.maxSimilarity} 이내)`,
    });
  }

  // 2) 분량 ─ 공백 제외 글자 수
  const origChars = nonSpaceLen(origBody);
  const outChars = nonSpaceLen(outBody);
  const lengthRatio = origChars ? outChars / origChars : 0;
  if (lengthRatio < o.minLengthRatio) {
    failures.push({
      code: 'length',
      message: `분량 ${outChars}자 / 원문 ${origChars}자 = ${(lengthRatio * 100).toFixed(0)}% (< ${o.minLengthRatio * 100}%)`,
    });
  }

  // 3) 자리표시자·빈 블록
  const placeholders = findPlaceholders(outItem);
  for (const h of placeholders) {
    failures.push({ code: 'placeholder', message: `자리표시자/빈 값: ${h.name} (${h.where})` });
  }
  // 요약 투 문장 (원문은 여러 문단인데 결과가 2문단 이하)
  const origParas = paragraphs(rawItem);
  const outParas = paragraphs(outItem);
  if (outParas.length > 0 && outParas.length <= 2 && origParas.length >= 4) {
    failures.push({
      code: 'summary',
      message: `결과가 ${outParas.length}문단 요약본 (원문 ${origParas.length}문단)`,
    });
  }

  // 4) 문단 구조 1:1 대응
  const align = paragraphAlignment(origParas, outParas);
  const structureChecked = origParas.length >= o.minParasForStructure && outParas.length >= o.minParasForStructure;
  const structureSame =
    structureChecked && origParas.length === outParas.length && align.ratio >= o.paragraphAlignRatio;
  if (structureSame) {
    failures.push({
      code: 'paragraph_structure',
      message: `문단 ${origParas.length}개가 원문과 1:1 대응 (경계 일치 ${align.aligned}/${align.outCount})`,
    });
  }

  // 5) 문체 — 원문에 없던 금지 표현 신규 유입
  const banned = newBannedExpressions(origTitle + '\n' + origBody, outTitle + '\n' + outBody);
  if (banned.newTotal >= o.maxNewBanned) {
    failures.push({
      code: 'style',
      message:
        `금지 표현 신규 ${banned.newTotal}개 (>= ${o.maxNewBanned}): ` +
        banned.additions.map((a) => `"${a.phrase}"×${a.added}`).join(', '),
    });
  } else if (banned.newTotal === 1) {
    warnings.push({
      code: 'style_one',
      message: `금지 표현 신규 1개: "${banned.additions[0].phrase}" (합격선 미만)`,
    });
  }

  // 6) 인용문 보존 — 원문의 따옴표 인용이 결과에 그대로
  const origQuotes = extractQuotes(origTitle + '\n' + origBody).filter((q) => q.inner.trim().length >= 2);
  const outText = outTitle + '\n' + outBody;
  const outQuotes = extractQuotes(outText);
  const outRaws = new Set(outQuotes.map((q) => q.raw));
  const outInners = new Set(outQuotes.map((q) => q.inner.replace(/\s+/g, ' ').trim()));
  const missingQuotes = [];
  const quoteTypeChanged = [];
  for (const q of origQuotes) {
    if (outRaws.has(q.raw)) continue;
    if (outInners.has(q.inner.replace(/\s+/g, ' ').trim())) quoteTypeChanged.push(q.raw);
    else missingQuotes.push(q.raw);
  }
  if (missingQuotes.length) {
    failures.push({
      code: 'quote',
      message:
        `인용문 ${missingQuotes.length}건 누락/변형: ` +
        missingQuotes.slice(0, 3).map((q) => q.slice(0, 40)).join(' | '),
    });
  }
  if (quoteTypeChanged.length) {
    warnings.push({
      code: 'quote_type',
      message: `따옴표 종류가 바뀐 인용문 ${quoteTypeChanged.length}건: ` +
        quoteTypeChanged.slice(0, 3).map((q) => q.slice(0, 40)).join(' | '),
    });
  }

  // 경고: 사진 크레딧·이미지
  const origCredits = [...new Set([...extractCredits(origBody), ...(rawItem?.blocks ?? [])
    .filter((b) => b?.type === 'image')
    .map((b) => String(b.caption ?? '').trim())
    .filter((c) => /사진|출처|제공|ⓒ/.test(c))])];
  const lostCredits = origCredits.filter((c) => c && !outText.includes(c));
  if (lostCredits.length) {
    warnings.push({
      code: 'credit',
      message: `사진 크레딧 ${lostCredits.length}건이 결과에 없음: ${lostCredits.slice(0, 2).join(' | ')}`,
    });
  }
  const origImages = (rawItem?.blocks ?? []).filter((b) => b?.type === 'image').length;
  const outImages = (outItem?.blocks ?? []).filter((b) => b?.type === 'image').length;
  if (origImages > 0 && outImages === 0) {
    warnings.push({ code: 'images', message: `원문 이미지 ${origImages}장이 결과에 없음 (--images 로 보존 가능)` });
  }
  if (!Array.isArray(outItem?.titleAlt) || outItem.titleAlt.filter((t) => String(t ?? '').trim()).length < 2) {
    warnings.push({ code: 'title_alt', message: '대안 제목이 2개가 아님' });
  }

  return {
    rank: Number(rawItem?.rank ?? outItem?.rank ?? 0),
    pass: failures.length === 0,
    failures,
    warnings,
    metrics: {
      similarity: Number(similarity.toFixed(4)),
      lengthRatio: Number(lengthRatio.toFixed(4)),
      origChars,
      outChars,
      paragraphs: { orig: origParas.length, out: outParas.length, aligned: align.aligned, ratio: Number(align.ratio.toFixed(2)), structureSame },
      banned: { newTotal: banned.newTotal, additions: banned.additions },
      quotes: { orig: origQuotes.length, out: outQuotes.length, missing: missingQuotes.length },
    },
  };
}

// ── 파일/배치 점검 ───────────────────────────────────────────────────────
async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
}

async function listPartFiles(dir) {
  const names = await fs.readdir(dir);
  return names.filter((n) => /^rewritten\.part-\d+-\d+\.json$/.test(n)).sort().map((n) => path.join(dir, n));
}

/** raw.json 하나에 대해 (rewritten.json + part 파일들) 을 랭크 기준으로 합친다 */
export async function loadBatch(dir) {
  const rawPath = path.join(dir, 'raw.json');
  const raw = await readJson(rawPath);
  const files = [];
  const finalPath = path.join(dir, 'rewritten.json');
  if (await exists(finalPath)) files.push(finalPath);
  for (const p of await listPartFiles(dir)) files.push(p);

  /** @type {Map<number,{item:object, files:string[]}>} */
  const byRank = new Map();
  for (const f of files) {
    const doc = await readJson(f);
    for (const it of doc.items ?? []) {
      const rank = Number(it.rank);
      const prev = byRank.get(rank);
      // rewritten.json(최종본)이 기준, part 는 없는 랭크를 채운다. part 끼리 겹치면 나중 파일이 이긴다.
      if (!prev) byRank.set(rank, { item: it, files: [f] });
      else {
        prev.files.push(f);
        if (path.basename(f) !== 'rewritten.json') prev.item = it;
      }
    }
  }
  return { raw, files, byRank, finalPath };
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 배치 폴더 점검.
 * @returns {{dir:string, rows:object[], summary:object}}
 */
export async function checkBatch(dir, opts = {}) {
  const { raw, files, byRank } = await loadBatch(dir);
  const rows = [];
  for (const rawItem of raw.items ?? []) {
    const hit = byRank.get(Number(rawItem.rank));
    if (!hit) {
      rows.push({
        rank: Number(rawItem.rank),
        status: 'missing',
        pass: false,
        failures: [{ code: 'missing', message: '리라이트 결과 없음(재작성 대기)' }],
        warnings: [],
        metrics: null,
        sources: [],
      });
      continue;
    }
    const report = checkItem(rawItem, hit.item, opts);
    rows.push({ ...report, status: report.pass ? 'pass' : 'fail', sources: hit.files });
  }
  const summary = {
    dir,
    total: (raw.items ?? []).length,
    pass: rows.filter((r) => r.status === 'pass').length,
    fail: rows.filter((r) => r.status === 'fail').length,
    missing: rows.filter((r) => r.status === 'missing').length,
    files: files.map((f) => path.relative(ROOT, f)),
  };
  return { dir, raw, rows, summary };
}

// ── CLI ──────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const o = { file: null, raw: null, batch: null, prune: false, json: false, quiet: false, requireComplete: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') o.file = argv[++i];
    else if (a === '--raw') o.raw = argv[++i];
    else if (a === '--batch') o.batch = argv[++i];
    else if (a === '--prune') o.prune = true;
    else if (a === '--json') o.json = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--require-complete') o.requireComplete = true;
    else if (a === '--similarity') o.maxSimilarity = Number(argv[++i]); // 임계값 조정(테스트용)
    else if (a === '--min-length') o.minLengthRatio = Number(argv[++i]);
    else if (a === '--max-new-banned') o.maxNewBanned = Number(argv[++i]);
    else if (a === '--paragraph-ratio') o.paragraphAlignRatio = Number(argv[++i]);
    else if (a === '--help' || a === '-h') return { help: true };
    else throw new UsageError(`알 수 없는 인자: ${a}`);
  }
  if (!o.file && !o.batch) throw new UsageError('--file <rewritten|part.json> --raw <raw.json> 또는 --batch <data/YYYY-MM-DD/HHMM> 이 필요합니다');
  if (o.file && !o.raw && !o.batch) {
    // 같은 폴더에 raw.json 이 있으면 그대로 쓴다
    o.raw = path.join(path.dirname(o.file), 'raw.json');
  }
  return o;
}

class UsageError extends Error {}

function statusMark(status) {
  return status === 'pass' ? '✓' : status === 'fail' ? '✗' : '·';
}

function formatRow(r) {
  const m = r.metrics;
  const head = m
    ? `유사도 ${m.similarity.toFixed(2)} / 분량 ${(m.lengthRatio * 100).toFixed(0)}% / ` +
      `문단 ${m.paragraphs.orig}→${m.paragraphs.out} / 금지어 신규 ${m.banned.newTotal} / 인용 ${m.quotes.orig - m.quotes.missing}/${m.quotes.orig}`
    : r.status === 'missing'
      ? '결과 없음'
      : '';
  const lines = [`  ${statusMark(r.status)} ${r.rank}위  ${head}`];
  if (r.status === 'missing') lines.push('       · 재작성 대기 (결과 없음)');
  for (const f of r.failures) {
    if (f.code !== 'missing') lines.push(`       · 불합격 ${f.code}: ${f.message}`);
  }
  for (const w of r.warnings) lines.push(`       · 경고 ${w.code}: ${w.message}`);
  return lines.join('\n');
}

async function pruneFile(file, failingRanks) {
  const doc = await readJson(file);
  const before = (doc.items ?? []).length;
  doc.items = (doc.items ?? []).filter((it) => !failingRanks.has(Number(it.rank)));
  const removed = before - doc.items.length;
  if (removed > 0) {
    doc.prunedAt = new Date().toISOString();
    await writeJsonAtomic(file, doc);
  }
  return removed;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) {
    console.log(`사용:
  node lib/rewrite-quality.mjs --file <파일.json> [--raw raw.json]     단건/청크 점검
  node lib/rewrite-quality.mjs --batch <data/YYYY-MM-DD/HHMM>           배치 전체 점검
옵션: --prune 불합격 항목 제거 · --json 기계용 출력 · --require-complete 미작성도 실패로
      --similarity N · --min-length N · --max-new-banned N · --paragraph-ratio N`);
    return 0;
  }
  const checkOpts = {
    maxSimilarity: opt.maxSimilarity ?? DEFAULTS.maxSimilarity,
    minLengthRatio: opt.minLengthRatio ?? DEFAULTS.minLengthRatio,
    maxNewBanned: opt.maxNewBanned ?? DEFAULTS.maxNewBanned,
    paragraphAlignRatio: opt.paragraphAlignRatio ?? DEFAULTS.paragraphAlignRatio,
  };

  if (opt.file) {
    const file = path.resolve(ROOT, opt.file);
    const rawPath = path.resolve(ROOT, opt.raw);
    const [doc, raw] = await Promise.all([readJson(file), readJson(rawPath)]);
    const rawByRank = new Map((raw.items ?? []).map((it) => [Number(it.rank), it]));
    const rows = (doc.items ?? []).map((it) => {
      const rawItem = rawByRank.get(Number(it.rank));
      if (!rawItem) {
        return {
          rank: Number(it.rank),
          status: 'fail',
          pass: false,
          failures: [{ code: 'no_raw', message: 'raw.json 에 같은 랭크가 없음' }],
          warnings: [],
          metrics: null,
        };
      }
      const r = checkItem(rawItem, it, checkOpts);
      return { ...r, status: r.pass ? 'pass' : 'fail' };
    });
    const failing = new Set(rows.filter((r) => r.status === 'fail').map((r) => r.rank));
    const summary = {
      file: path.relative(ROOT, file),
      raw: path.relative(ROOT, rawPath),
      total: rows.length,
      pass: rows.length - failing.size,
      fail: failing.size,
      missing: (raw.items ?? []).length - (doc.items ?? []).length,
    };

    let pruned = 0;
    let queueFile = null;
    if (opt.prune && failing.size) {
      pruned = await pruneFile(file, failing);
      queueFile = path.join(path.dirname(file), 'rewrite-queue.json');
      const prev = (await exists(queueFile)) ? await readJson(queueFile) : { ranks: [] };
      const ranks = [...new Set([...(prev.ranks ?? []), ...failing])].sort((a, b) => a - b);
      await writeJsonAtomic(queueFile, {
        date: raw.date ?? null,
        time: raw.time ?? null,
        ranks,
        reason: 'quality-gate',
        updatedAt: new Date().toISOString(),
      });
    }

    if (opt.json) {
      console.log(JSON.stringify({ summary, rows, pruned, queue: queueFile && path.relative(ROOT, queueFile) }, null, 2));
    } else if (!opt.quiet) {
      console.log(`품질 게이트 — ${summary.file} (${summary.total}건)`);
      for (const r of rows) console.log(formatRow(r));
      console.log(
        `합계: ${summary.total}건 점검 · 합격 ${summary.pass} · 불합격 ${summary.fail}` +
          (pruned ? ` · 제거 ${pruned}건 → ${path.relative(ROOT, queueFile)}` : ''),
      );
    }
    return summary.fail ? 1 : 0;
  }

  // 배치 전체
  const dir = path.resolve(ROOT, opt.batch);
  const { rows, summary, raw: batchRaw } = await checkBatch(dir, checkOpts);

  let prunedTotal = 0;
  let queueFile = null;
  if (opt.prune) {
    const failing = new Set(rows.filter((r) => r.status === 'fail').map((r) => r.rank));
    if (failing.size) {
      for (const f of summary.files.map((f) => path.resolve(ROOT, f))) prunedTotal += await pruneFile(f, failing);
      queueFile = path.join(dir, 'rewrite-queue.json');
      const prev = (await exists(queueFile)) ? await readJson(queueFile) : { ranks: [] };
      const ranks = [...new Set([...(prev.ranks ?? []), ...failing])].sort((a, b) => a - b);
      await writeJsonAtomic(queueFile, {
        date: batchRaw?.date ?? path.basename(path.dirname(dir)),
        time: batchRaw?.time ?? path.basename(dir),
        ranks,
        reason: 'quality-gate',
        updatedAt: new Date().toISOString(),
      });
    }
  }

  const reportFile = path.join(dir, 'quality-report.json');
  await writeJsonAtomic(reportFile, {
    generatedAt: new Date().toISOString(),
    thresholds: checkOpts,
    summary,
    rows,
    pruned: prunedTotal,
  });

  if (opt.json) {
    console.log(JSON.stringify({ summary, rows, pruned: prunedTotal, report: path.relative(ROOT, reportFile) }, null, 2));
  } else if (!opt.quiet) {
    console.log(`품질 게이트 — ${path.relative(ROOT, dir)}  (${summary.pass + summary.fail}/${summary.total} 작성)`);
    for (const r of rows) console.log(formatRow(r));
    console.log(
      `합계: ${summary.total}건 · 합격 ${summary.pass} · 불합격 ${summary.fail} · 미작성 ${summary.missing}` +
        (prunedTotal ? ` · 제거 ${prunedTotal}건 → ${path.relative(ROOT, queueFile)}` : '') +
        `\n보고서: ${path.relative(ROOT, reportFile)}`,
    );
  }
  if (summary.fail || (opt.requireComplete && summary.missing)) return 1;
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
      console.error('품질 게이트 실패:', err.message);
      process.exit(2);
    });
}

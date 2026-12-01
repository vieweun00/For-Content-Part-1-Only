#!/usr/bin/env node
// data/** → site/data.js (사이트가 읽는 단 하나의 파일)
//
// data/<날짜>/<HHMM>/raw.json  (+ 같은 폴더 rewritten.json 이 있으면 합친다)
//   → window.ARCHIVE = { generatedAt, batches:[ {id,date,time,source,count,doneCount,items:[…]} ] }
//
// 배치 id = <날짜>_<폴더명>  (한 번 정해지면 바뀌지 않는다 — 복사 기록이 id로 묶인다)
//
// 사용: node lib/build-site.mjs [--data data] [--out site/data.js]
//
// publish.mjs · auto-cycle.mjs 는 이 파일의 buildSite() 를 그대로 가져다 쓴다(빌드 규칙 한 곳).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const o = { data: 'data', out: 'site/data.js' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data') o.data = argv[++i];
    else if (argv[i] === '--out') o.out = argv[++i];
  }
  return o;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`${file}: ${err.message}`);
  }
}

function kstIso(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const g = (t) => p.find((x) => x.type === t)?.value;
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}:${g('second')}+09:00`;
}

/** data/<날짜>/<HHMM>/raw.json 을 모두 찾는다 */
export async function findBatches(dataDir) {
  const out = [];
  let dates;
  try {
    dates = await fs.readdir(dataDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const d of dates.filter((x) => x.isDirectory()).sort()) {
    const dateDir = path.join(dataDir, d.name);
    for (const b of (await fs.readdir(dateDir, { withFileTypes: true })).filter((x) => x.isDirectory())) {
      const dir = path.join(dateDir, b.name);
      const raw = await readJson(path.join(dir, 'raw.json'));
      if (!raw) continue;
      out.push({ date: d.name, folder: b.name, dir, raw });
    }
  }
  return out;
}

function mergeItems(raw, rewritten) {
  const rw = new Map((rewritten?.items ?? []).map((it) => [Number(it.rank), it]));
  return (raw.items ?? []).map((it) => {
    const r = rw.get(Number(it.rank)) ?? null;
    return {
      rank: it.rank,
      url: it.url,
      press: it.pressName ?? '',
      pressRank: it.pressRank ?? null,
      original: { title: it.title, blocks: it.blocks ?? [] },
      rewritten: r
        ? { title: r.title ?? '', titleAlt: r.titleAlt ?? [], blocks: r.blocks ?? [] }
        : null,
    };
  });
}

/**
 * data/** → site/data.js
 * @param {{dataDir:string, outFile:string, log?:(s:string)=>void}} p
 * @returns {Promise<{outFile:string, batches:object[]}>}
 */
export async function buildSite({ dataDir, outFile, log = (s) => console.log(s) }) {
  const found = await findBatches(dataDir);
  if (!found.length) {
    throw new Error(`${path.relative(ROOT, dataDir)} 에 raw.json 이 없습니다. 먼저 collect.mjs 를 실행하세요.`);
  }

  const batches = [];
  for (const f of found) {
    const rewritten = await readJson(path.join(f.dir, 'rewritten.json'));
    const items = mergeItems(f.raw, rewritten);
    batches.push({
      id: `${f.date}_${f.folder}`,
      date: f.raw.date ?? f.date,
      time: f.raw.time ?? '',
      source: f.raw.source ?? 'naver-news-ranking',
      count: f.raw.count ?? items.length,
      doneCount: items.filter((it) => it.rewritten).length,
      items,
    });
  }
  batches.sort((a, b) => (a.date === b.date ? b.time.localeCompare(a.time) : b.date.localeCompare(a.date)));

  const archive = { generatedAt: kstIso(), batches };
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, `window.ARCHIVE = ${JSON.stringify(archive, null, 1)};\n`, 'utf8');

  batches.forEach((b) => {
    log(`  ${b.id}  ${b.doneCount}/${b.count} 리라이트  (${b.source})`);
  });
  log(
    `생성: ${path.relative(ROOT, outFile)} — 배치 ${batches.length}개, 기사 ${batches.reduce((n, b) => n + b.items.length, 0)}건`,
  );
  return { outFile, batches };
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  await buildSite({ dataDir: path.resolve(ROOT, opt.data), outFile: path.resolve(ROOT, opt.out) });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('빌드 실패:', err.message);
    process.exit(1);
  });
}

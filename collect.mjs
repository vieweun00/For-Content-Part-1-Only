#!/usr/bin/env node
// 수집 — 네이버 뉴스 '많이 본 랭킹' → data/<날짜>/<HHMM>/raw.json
//
// 브라우저를 쓰지 않는다. 랭킹 화면의 HTML 을 그대로 받아 파싱한다.
//   1) 랭킹 화면: https://m.news.naver.com/rankingList          (언론사별 박스 5개 × 5건 = 25건)
//   2) 보충:      https://media.naver.com/press/<id>/ranking   (그 언론사의 6~20위)
//   3) 본문:      https://n.news.naver.com/article/<oid>/<aid>
//
// 순서: 언론사 1위끼리 → 2위끼리 … (lib/ranking-list.mjs 의 interleaveByPress)
//       같은 언론사 기사가 한 배치를 독차지하지 않으면서, 합친 순위에서도 인기순이 유지된다.
//       각 항목에 pressRank(그 언론사 안에서의 순위)를 함께 남긴다.
//
// 중복 스킵
//   · 같은 날짜(data/<YYYY-MM-DD>/) 폴더의 기존 raw.json 에서 기사 id(<oid>/<aid>)를 모아
//     이미 받은 기사는 본문 요청조차 하지 않는다(리라이트 비용 절반). --no-dedupe 로 끈다.
//   · 중복을 건너뛰느라 limit 이 모자라면 다음 후보(다음 순위·다음 언론사)로 이어서 채운다.
//
// 예절
//   · 요청 사이 --delay(기본 350ms) 만큼 쉰다. 429(Too Many Requests)·5xx 는 지수 백오프로 재시도.
//   · --limit 기본 30, 요청 수는 대략 (1 + 언론사 수 + 수집 건수) 회.
//
// 사용:
//   node collect.mjs                              # 오늘(서울 기준) 랭킹 30건
//   node collect.mjs --limit 5
//   node collect.mjs --date 2026-11-30 --limit 10  # 그 날짜의 랭킹
//   node collect.mjs --out data --delay 600
//   node collect.mjs --no-dedupe                   # 같은 날짜에 이미 받은 기사도 다시 받는다
//
// 출력: data/<YYYY-MM-DD>/<HHMM>/raw.json
//   { "date":"YYYY-MM-DD", "time":"HH:MM", "source":"naver-news-ranking",
//     "ranking":{"url":"…","date":"YYYY-MM-DD","presses":[{"id":"081","name":"서울신문"}]},
//     "count":30,
//     "items":[ { "rank":1, "id":"081/0003704643", "url":"https://n.news.naver.com/article/081/0003704643",
//                 "title":"…", "source":"naver-news-ranking", "pressId":"081", "pressName":"서울신문", "pressRank":1,
//                 "blocks":[ {"type":"text","text":"…"}, {"type":"image","src":"…","caption":"사진=…"} ] } ] }

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractArticle } from './lib/extract-article.mjs';
import { parseRankingListHtml, parsePressRankingHtml, interleaveByPress } from './lib/ranking-list.mjs';
import { loadExistingIds, uniqueBatchDir } from './lib/collect-dedupe.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BASE = 'https://m.news.naver.com';
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const TZ = 'Asia/Seoul';
const SOURCE = 'naver-news-ranking';

function parseArgs(argv) {
  const o = {
    limit: 30,
    date: null,
    out: 'data',
    quiet: false,
    dedupe: true,
    delay: 350,
    maxPresses: 12,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--date') o.date = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--delay') o.delay = Number(argv[++i]);
    else if (a === '--max-presses') o.maxPresses = Number(argv[++i]);
    else if (a === '--page') o.page = Number(argv[++i]); // 옛 인자 — 무시(랭킹은 페이지가 없다)
    else if (a === '--max-pages') o.maxPages = Number(argv[++i]); // 옛 인자 — 무시
    else if (a === '--no-dedupe') o.dedupe = false;
    else if (a === '--dedupe') o.dedupe = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('사용: node collect.mjs [--limit 30] [--date YYYY-MM-DD] [--out data] [--delay 350] [--max-presses 12] [--no-dedupe]');
      process.exit(0);
    } else {
      console.error(`알 수 없는 인자: ${a}`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(o.limit) || o.limit < 1) throw new Error('--limit 은 1 이상의 정수');
  if (!Number.isFinite(o.delay) || o.delay < 0) throw new Error('--delay 는 0 이상의 숫자');
  if (o.date && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error('--date 는 YYYY-MM-DD');
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 서울 기준 현재 시각 조각 */
function nowSeoul() {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t)?.value;
  return {
    date: `${g('year')}-${g('month')}-${g('day')}`,
    hhmm: `${g('hour')}${g('minute')}`,
    time: `${g('hour')}:${g('minute')}`,
  };
}

/**
 * HTML 한 장 받기 — 429·5xx 는 기다렸다 다시, 4xx(429 제외)는 바로 실패.
 */
async function fetchText(url, { tries = 3, referer = `${BASE}/rankingList` } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Referer: referer,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ko-KR,ko;q=0.9',
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 429 || res.status >= 500) {
        throw Object.assign(new Error(`HTTP ${res.status} ${url}`), { retryable: true });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      const html = await res.text();
      if (!html || html.length < 500) throw Object.assign(new Error(`응답이 비었습니다 ${url}`), { retryable: true });
      return html;
    } catch (err) {
      lastErr = err;
      const retryable = err.retryable || err.name === 'TimeoutError' || /fetch failed|network/i.test(err.message);
      if (!retryable || attempt === tries) break;
      await sleep(1_500 * attempt * attempt); // 1.5s → 6s → 13.5s
    }
  }
  throw lastErr;
}

/** 랭킹 화면 → 언론사별 박스 */
async function fetchRankingList(date, log) {
  const url = `${BASE}/rankingList${date ? `?date=${date.replace(/-/g, '')}` : ''}`;
  const html = await fetchText(url, { referer: `${BASE}/` });
  const parsed = parseRankingListHtml(html);
  if (!parsed.presses.length) {
    throw new Error(`랭킹 화면에서 기사 목록을 찾지 못했습니다 (${url}) — 화면 구조가 바뀌었는지 확인하세요`);
  }
  log?.(`  랭킹 화면: ${parsed.presses.map((p) => p.pressName || p.pressId).join(' · ')} (${parsed.presses.reduce((n, p) => n + p.items.length, 0)}건)`);
  return { url, ...parsed };
}

/**
 * 후보 목록 만들기 — 랭킹 박스(1~5위) → 언론사 랭킹 페이지(6위~).
 * 본문을 받기 전에 "무엇을 어떤 순서로" 볼지 정해 둔다(중복 스킵으로 모자라면 뒤에서 채운다).
 */
async function buildCandidates({ ranking, date, limit, maxPresses, delay, log }) {
  const head = interleaveByPress(ranking.presses, 1);
  const extras = [];
  const used = new Set(ranking.presses.map((p) => p.pressId));
  const dateParam = date ? `&date=${date.replace(/-/g, '')}` : '';

  // 6위 이하를 채우려면 언론사별 랭킹 페이지가 필요하다 — 화면에 실린 언론사부터 차례로
  const queue = ranking.presses
    .map((p) => ({ pressId: p.pressId, pressName: p.pressName, url: p.rankingUrl || `https://media.naver.com/press/${p.pressId}/ranking?type=popular` }))
    .filter((p) => p.pressId);

  const fetchPress = async (meta) => {
    const url = `${meta.url}${meta.url.includes('?') ? dateParam : `?type=popular${dateParam}`}`;
    const html = await fetchText(url, { referer: `${BASE}/rankingList` });
    const parsed = parsePressRankingHtml(html);
    if (!parsed.items.length) return null;
    return { pressId: meta.pressId || parsed.pressId, pressName: meta.pressName || parsed.pressName, items: parsed.items, url };
  };

  // 1) 화면에 실린 언론사 5곳의 6~20위
  const pages = [];
  for (const meta of queue) {
    if (head.length + extras.length >= limit + 20) break;
    try {
      const page = await fetchPress(meta);
      if (page) pages.push(page);
    } catch (err) {
      log?.(`  ! ${meta.pressName || meta.pressId} 랭킹 페이지를 받지 못했습니다: ${err.message}`);
    }
    await sleep(delay);
  }
  extras.push(...interleaveByPress(pages, 6));

  // 2) 그래도 모자라면 아직 안 쓴 언론사를 더 본다(랭킹 화면의 언론사 목록 순서)
  let pool = [...ranking.pressIds];
  let idx = 0;
  while (head.length + extras.length < limit && pool && used.size < maxPresses) {
    const id = pool.find((x) => !used.has(x));
    if (!id) break;
    used.add(id);
    try {
      const page = await fetchPress({ pressId: id, pressName: '' });
      if (page) extras.push(...interleaveByPress([page], 6));
    } catch (err) {
      log?.(`  ! ${id} 랭킹 페이지를 받지 못했습니다: ${err.message}`);
    }
    idx++;
    await sleep(delay);
    if (idx > maxPresses) break;
  }

  const seen = new Set();
  return [...head, ...extras].filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const t = nowSeoul();
  const date = opt.date ?? t.date; // 목록 기준일
  const dateDir = path.join(ROOT, opt.out, date);
  // 이미 있는 배치 폴더는 덮어쓰지 않는다(배치 id 가 바뀌면 복사 기록이 끊긴다).
  const picked = await uniqueBatchDir(dateDir, t.hhmm);
  const outDir = picked.dir;
  const outFile = path.join(outDir, 'raw.json');

  const say = opt.quiet ? () => {} : (s) => console.log(s);
  const existingIds = opt.dedupe ? await loadExistingIds(dateDir) : new Set();

  say(`네이버 뉴스 '많이 본 랭킹' 수집 — ${date} ${t.time} (서울)`);
  say(`  랭킹: ${BASE}/rankingList${opt.date ? `?date=${date.replace(/-/g, '')}` : ''}`);
  say(
    `  중복 판정: ${opt.dedupe ? `켜짐 — ${path.relative(ROOT, dateDir)} 기존 raw.json ${existingIds.size}건의 기사 id 와 비교` : '꺼짐(--no-dedupe)'}`,
  );
  if (picked.name !== t.hhmm) say(`  ! ${t.hhmm} 폴더에 이미 수집분이 있어 ${picked.name} 로 저장합니다`);

  const ranking = await fetchRankingList(opt.date ? date : '', say);
  const candidates = await buildCandidates({
    ranking,
    date: opt.date ? date : '',
    limit: opt.limit,
    maxPresses: opt.maxPresses,
    delay: opt.delay,
    log: say,
  });

  const items = [];
  let skipped = 0;
  let failed = 0;
  const known = new Set(existingIds);

  for (const cand of candidates) {
    if (items.length >= opt.limit) break;
    if (opt.dedupe && known.has(cand.id)) {
      skipped++;
      continue;
    }
    try {
      const html = await fetchText(cand.url, { referer: ranking.url });
      const art = extractArticle(html);
      const blocks = art.blocks ?? [];
      if (!blocks.some((b) => b.type === 'text')) throw new Error('본문 문단을 추출하지 못했습니다');
      items.push({
        rank: items.length + 1,
        id: cand.id,
        url: cand.url,
        title: (art.title || cand.title || '').trim(),
        source: SOURCE,
        pressId: cand.pressId || cand.oid,
        pressName: art.pressName || cand.pressName || '',
        pressRank: cand.pressRank,
        blocks,
      });
      known.add(cand.id);
    } catch (err) {
      failed++;
      say(`  ! 후보 ${cand.id} (${cand.pressName || cand.oid}) 수집 실패: ${err.message}`);
    }
    await sleep(opt.delay);
  }

  if (!items.length) {
    say(`  새 기사 0건 — 이미 수집한 기사 ${skipped}건을 건너뛰었습니다. raw.json 을 쓰지 않습니다.`);
    if (opt.json) console.log(JSON.stringify({ ok: true, count: 0, skipped, failed }));
    return { count: 0 };
  }

  const payload = {
    date,
    time: t.time,
    source: SOURCE,
    ranking: {
      url: ranking.url,
      date: ranking.date || date,
      presses: ranking.presses.map((p) => ({ id: p.pressId, name: p.pressName })),
    },
    count: items.length,
    items,
  };
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(outFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  if (!opt.quiet) {
    const dist = new Map();
    for (const it of items) dist.set(it.pressName || it.pressId, (dist.get(it.pressName || it.pressId) || 0) + 1);
    items.forEach((it) => {
      const imgs = it.blocks.filter((b) => b.type === 'image').length;
      const texts = it.blocks.filter((b) => b.type === 'text').length;
      console.log(`  ${it.rank}. [${it.pressName} ${it.pressRank}위 · ${texts}문단/${imgs}사진] ${it.title}`);
    });
    console.log(`  언론사 분포: ${[...dist].map(([n, c]) => `${n} ${c}`).join(' · ')}`);
    console.log(`저장: ${path.relative(ROOT, outFile)} (${items.length}건, 중복 스킵 ${skipped}건, 실패 ${failed}건)`);
  }
  if (opt.json) console.log(JSON.stringify({ ok: true, count: items.length, skipped, failed, dir: path.relative(ROOT, outDir) }));
  return { count: items.length, dir: outDir };
}

main().catch((err) => {
  console.error('수집 실패:', err.message);
  process.exit(1);
});

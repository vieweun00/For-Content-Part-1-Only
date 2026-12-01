// 네이버 뉴스 랭킹 HTML 파서
//
// 두 종류의 페이지를 같은 모양으로 바꾼다.
//   1) https://m.news.naver.com/rankingList          ← 많이 본 랭킹(언론사별 박스 5개 × 5건)
//   2) https://media.naver.com/press/<id>/ranking    ← 한 언론사의 많이 본 랭킹(20건)
//
// 두 페이지의 기사 항목 마크업이 같다.
//   <li> <a href="https://n.news.naver.com/article/<oid>/<aid>?ntype=RANKING" …>
//          <em class="list_ranking_num">1</em>
//          <div class="list_content"><strong class="list_title">제목</strong>
//                                    <span class="list_time">5시간전</span> | <span class="list_view">8,512</span></div>
//          <div class="list_img"><img src="…"></div>
//        </a> </li>
//
// 그래서 기사 링크(<a> … </a>) 하나를 단위로 뽑고, 그 안의 순위·제목·시각·조회수·썸네일을 읽는다.
//
// 의존성 없음.

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  middot: '·', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©',
};

export function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+|#\d+);/g, (m, name) => (ENTITIES[name] !== undefined ? ENTITIES[name] : m));
}

function safeChar(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function text(s) {
  return decodeEntities(String(s ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** "5시간전" · "8,512" 같은 표시 문자열을 정리 */
function tidy(s) {
  return text(s).replace(/^조회수\s*/, '').trim();
}

/**
 * 랭킹 HTML 한 조각에서 기사 항목을 뽑는다.
 * @param {string} html
 * @returns {Array<{rank:number, oid:string, aid:string, id:string, url:string, title:string, timeAgo:string, viewCount:string, thumb:string}>}
 */
export function parseRankedAnchors(html) {
  const out = [];
  const aRe = /<a\b[^>]*href="((?:https?:)?\/\/n\.news\.naver\.com\/article\/(\d+)\/(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(String(html ?? '')))) {
    const [, href, oid, aid, inner] = m;
    const rankM = inner.match(/<em[^>]*class="[^"]*list_ranking_num[^"]*"[^>]*>\s*([\d,]+)\s*<\/em>/i);
    if (!rankM) continue; // 순위가 붙은 기사만 (같은 화면의 다른 링크 제외)
    const titleM = inner.match(/<strong[^>]*class="[^"]*list_title[^"]*"[^>]*>([\s\S]*?)<\/strong>/i);
    const timeM = inner.match(/<span[^>]*class="[^"]*list_time[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const viewM = inner.match(/<span[^>]*class="[^"]*list_view[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const imgM = inner.match(/<img\b[^>]*\bsrc="([^"]+)"/i);
    out.push({
      rank: Number(rankM[1].replace(/,/g, '')),
      oid,
      aid,
      id: `${oid}/${aid}`,
      url: `https://n.news.naver.com/article/${oid}/${aid}`,
      href: href.startsWith('//') ? `https:${href}` : href.replace(/^http:\/\//, 'https://'),
      title: text(titleM?.[1] ?? ''),
      timeAgo: tidy(timeM?.[1] ?? ''),
      viewCount: tidy(viewM?.[1] ?? ''),
      thumb: imgM ? imgM[1].replace(/^http:\/\//, 'https://') : '',
    });
  }
  // 같은 기사가 두 번 나오면 첫 것만
  const seen = new Set();
  return out.filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));
}

/**
 * m.news.naver.com/rankingList — 언론사별 박스
 * @returns {{date:string, presses:Array<{pressId:string, pressName:string, rankingUrl:string, items:Array}>, pressIds:string[]}}
 */
export function parseRankingListHtml(html) {
  const s = String(html ?? '');
  const presses = [];
  const boxRe = /<div class="rankingnews_box">([\s\S]*?)(?=<div class="rankingnews_box">|<button type="button" class="button_rankingnews_more"|<\/body>)/g;
  let m;
  while ((m = boxRe.exec(s))) {
    const box = m[1];
    const pressM = box.match(/media\.naver\.com\/press\/(\d+)\/ranking/);
    const nameM = box.match(/<strong[^>]*class="[^"]*rankingnews_name[^"]*"[^>]*>([\s\S]*?)<\/strong>/i);
    const items = parseRankedAnchors(box);
    if (!items.length) continue;
    presses.push({
      pressId: pressM ? pressM[1] : (items[0]?.oid ?? ''),
      pressName: text(nameM?.[1] ?? ''),
      rankingUrl: pressM ? `https://media.naver.com/press/${pressM[1]}/ranking?type=popular` : '',
      items,
    });
  }
  // 날짜 표시: <strong>2026. 12. 01. 화</strong>
  const dateM = s.match(/<div class="rankingnews_date">[\s\S]*?<strong>\s*(\d{4})\.\s*(\d{2})\.\s*(\d{2})\./);
  const date = dateM ? `${dateM[1]}-${dateM[2]}-${dateM[3]}` : '';
  // 이 화면에 실린 언론사 목록(더보기용) — 문서 순서 그대로
  const pressIds = [...new Set([...s.matchAll(/media\.naver\.com\/press\/(\d+)\/ranking\?type=popular/g)].map((x) => x[1]))];
  return { date, presses, pressIds };
}

/**
 * media.naver.com/press/<id>/ranking — 한 언론사의 랭킹
 * @returns {{pressId:string, pressName:string, items:Array}}
 */
export function parsePressRankingHtml(html) {
  const s = String(html ?? '');
  const items = parseRankedAnchors(s);
  const nameM =
    s.match(/<h3[^>]*class="[^"]*press_hd_name[^"]*"[^>]*>([\s\S]*?)<\/h3>/i) ||
    s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let pressName = text(nameM?.[1] ?? '').replace(/\s*::\s*네이버\s*뉴스\s*$/, '').trim();
  const idM = s.match(/press\/(\d+)\/ranking/);
  return { pressId: idM ? idM[1] : (items[0]?.oid ?? ''), pressName, items };
}

/**
 * 여러 언론사의 랭킹을 "차례대로 한 건씩" 섞는다 — 언론사 1위끼리, 그다음 2위끼리.
 * (같은 언론사 기사가 한 배치를 독차지하지 않게 하고, 합친 순위에서도 인기순이 유지된다)
 * @param {Array<{pressId:string, pressName:string, items:Array}>} presses
 * @param {number} from  시작 순위(1부터)
 * @returns {Array<object>} 언론사 정보가 붙은 기사 항목
 */
export function interleaveByPress(presses, from = 1) {
  const out = [];
  const maxRank = presses.reduce((n, p) => Math.max(n, ...p.items.map((i) => i.rank), 0), 0);
  for (let rank = from; rank <= maxRank; rank++) {
    for (const p of presses) {
      const it = p.items.find((i) => i.rank === rank);
      if (it) out.push({ ...it, pressId: p.pressId, pressName: p.pressName, pressRank: it.rank });
    }
  }
  return out;
}

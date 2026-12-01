// 네이버 뉴스 기사 HTML → 블록 배열 추출
//
// 입력: n.news.naver.com/article/<oid>/<aid> · m.news.naver.com/article/<oid>/<aid>
//       (또는 구형 n.news.naver.com/mnews/article/<oid>/<aid>) 의 응답 HTML
// 출력: [{ type:'text', text }, { type:'image', src, caption }]
//
// 실제 마크업 기준(2026-12 확인)
//   본문 컨테이너  <article id="dic_area">  ⊂ <div id="newsct_article">  (구형: <div id="articeBody">)
//   요약 모듈      <strong class="media_end_summary">…</strong>       → 버린다
//   사진           <span class="end_photo_org"> … <img data-src="…">  → 남긴다(지연 로딩이라 data-src)
//                  캡션 <em class="img_desc">…</em> 또는 img 의 alt 속성
//   소제목         <div class="navernews_end_title">…</div>            → 한 문단으로 남긴다
//   광고/제보/구독 <div class="artical-btm">· ad_box · vod_player_wrap → 버린다
//   바이라인        문단 앞 [제호 | 이름 기자] · 문단 끝 "홍길동 기자" · 이메일 · (영상취재 : …)
//   저작권          본문 밖 <div class="copyright">                    → 애초에 들어오지 않는다
//
// 원칙: 버리는 것은 "이 기사를 누가 썼나"와 홍보·광고이고,
//       사진 캡션의 크레딧(사진=…, ⓒ…, 출처:…)은 한 글자도 바꾸지 않고 남긴다.
//
// 의존성 없음. 태그 균형을 세어 컨테이너를 잘라 낸다(정규식 한 줄로 <div> 를 닫지 않는다).

const PARA = '\n\n';
const MARK = '@@IMG@@';

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#039': "'",
  middot: '·', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  copy: '©', deg: '°', times: '×',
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

function tidyText(s) {
  return String(s ?? '')
    .replace(/[\u00a0\u200b\ufeff]/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, PARA)
    .trim();
}

/** 네이버 이미지 URL 을 웹에서 바로 쓸 수 있는 형태로 (http→https, 프로토콜 상대 URL 보정) */
export function normalizeImageUrl(url) {
  if (!url) return '';
  return String(url)
    .trim()
    .replace(/^\/\//, 'https://')
    .replace(/^http:\/\//, 'https://')
    .replace(/&amp;/g, '&');
}

// ── 태그 균형으로 요소 하나를 잘라 내기 ────────────────────────────────────
/** startIdx 에서 시작하는 <tag> 의 짝이 맞는 </tag> 까지 위치를 찾는다 */
function matchElement(html, tag, startIdx) {
  const openTagEnd = html.indexOf('>', startIdx) + 1;
  if (openTagEnd <= 0) return { start: startIdx, innerStart: html.length, innerEnd: html.length, end: html.length };
  if (html.slice(startIdx, openTagEnd).endsWith('/>')) {
    return { start: startIdx, innerStart: openTagEnd, innerEnd: openTagEnd, end: openTagEnd };
  }
  const re = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = openTagEnd;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth--;
      if (depth === 0) {
        return { start: startIdx, innerStart: openTagEnd, innerEnd: m.index, end: m.index + m[0].length };
      }
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  return { start: startIdx, innerStart: openTagEnd, innerEnd: html.length, end: html.length };
}

/** 지정한 속성(예: id="dic_area")을 가진 첫 요소의 위치. 없으면 null */
function findElement(html, tag, attrPattern) {
  const re = new RegExp(`<${tag}\\b[^>]*${attrPattern}[^>]*>`, 'i');
  const m = re.exec(html);
  if (!m) return null;
  return matchElement(html, tag, m.index);
}

/** 요소 안의 텍스트만 뽑는다 */
function elementText(html, tag, attrPattern) {
  const r = findElement(html, tag, attrPattern);
  if (!r) return '';
  return stripHtml(html.slice(r.innerStart, r.innerEnd));
}

/** class 가 조건에 맞는 요소를 모두 지운다(중첩 태그 균형 유지) */
function removeElementsByClass(html, classRe) {
  let out = html;
  for (let guard = 0; guard < 300; guard++) {
    const tagRe = /<([a-zA-Z][\w:-]*)\b[^>]*class\s*=\s*"([^"]*)"[^>]*>/g;
    let target = null;
    let m;
    while ((m = tagRe.exec(out))) {
      if (!classRe.test(m[2])) continue;
      target = { tag: m[1].toLowerCase(), start: m.index };
      break;
    }
    if (!target) break;
    const r = matchElement(out, target.tag, target.start);
    out = out.slice(0, r.start) + out.slice(r.end);
  }
  return out;
}

// ── 버리는 것 ────────────────────────────────────────────────────────────
const DROP_CLASS = [
  /media_end_summary/, // 네이버 요약 모듈
  /artical-btm/, // 제보하기·구독 홍보 블록
  /vod_player_wrap/, // 동영상 플레이어 껍데기
  /_VIDEO_AREA_WRAP/,
  /nbd_btnz/, // "원본보기" 버튼
  /_PHOTO_VIEWER/,
  /(?:^|[\s"])(?:ad_box|ad_area|ad_wrap|adsbygoogle|_AD_WRAP)(?:[\s"]|$)/,
  /(?:^|[\s"])(?:promotion|promo|banner|subscribe|related|recommend|reporter|newsletter)(?:[\s"_]|$)/,
  /(?:^|\s)copyright(?:\s|$)/,
  /media_end_categorize/,
  /media_end_channel_banner/,
  /_CHANNEL_(?:BANNER|LAYER|REMOVE_LAYER)/,
];

const DROP_TAGS = ['script', 'style', 'iframe', 'noscript', 'ins', 'button', 'form', 'svg', 'object', 'embed', 'select', 'textarea'];

// 줄 단위로 버리는 문구 (바이라인·구독 유도·저작권·광고 안내)
const NOISE_LINE = [
  /^저작권자\s*[ⓒ©]/,
  /^copyright\s*[ⓒ©]/i,
  /^ⓒ/,
  /무단\s*(?:전재|재배포)/,
  /재배포\s*(?:금지|및)/,
  /AI\s*학습/,
  /^※\s*본\s*기사는\s*.*(?:제공|협찬)/,
  /^[▶▷■□☞◎●◆◇★☆]/,
  /^※\s*(?:네이버|카카오톡|구독|알림|제보)/,
  /^(?:네이버\s*)?(?:연예|뉴스|스포츠)?\s*(?:알림|구독)\s*(?:받기|하기|신청)/,
  /구독(?:하기|신청|하면|하고)\s*(?:클릭|눌러|해)/,
  /기사\s*제보|기사\s*문의|제보는|제보\s*받습니다|제보하기|제보\s*[:：]/,
  /앱\s*(?:다운로드|설치)/,
  /^\[?(?:무료|유료)\s*구독\]?/,
  /^사진\s*제공\s*[:：]?\s*$/,
  /^(?:촬영|영상취재|영상편집|그래픽|구성|연출|편집)\s*(?:기자)?\s*[:：]/, // 촬영기자:홍길동/영상편집:…
  /유료\s*(?:플랫폼|구독\s*서비스)|구독하시면/, // 유료 플랫폼 구독 홍보 문단
  /^\((?:영상취재|영상편집|촬영|그래픽)\s*[:：]/, // (영상취재 : 홍길동, 영상편집 : 김철수)
  /^\[(?:영상취재|영상편집|촬영|그래픽|구성|연출|편집)/, // [영상취재 홍길동 영상편집 김철수]
  /^[<\[【［(◀◁]?\s*(?:앵커|앵커멘트|기자|리포터|리포트|현장|인터뷰|캐스터|진행자)\s*[>\]】］)▶▷]?\s*$/, // <앵커> · [기자] · 【 앵커 】 · ◀ 앵커 ▶ 같은 방송 원고 표시
  /^지금까지\s.{0,80}(?:뉴스|보도였습니다|입니다)\s*\.?$/, // 방송 마무리 멘트
  /^\[[^\]]{0,40}기자[^\]]*\]\s*$/, // [김규림 기자 imkyurim@….com] 같은 문단 끝 바이라인
  /^\[?(?:화면|영상)\s*제공/, // [화면제공 한양대] 같은 방송 협조 표시
  /^(?:앵커|기자)\s*한마디였습니다/, // 방송 마무리
];

// 문단 맨 앞에 붙는 바이라인 접두 (예: "[스타뉴스 | 유수연 기자] ", "(MHN 김소영 기자) ")
const BYLINE_LEAD = [
  /^\[[^\]]{0,40}기자\]\s*/,
  /^\[[^\]]{0,40}특파원\]\s*/,
  /^\[[^\]]{0,40}(?:통신원|리포터)\]\s*/,
  /^\([^)]{0,40}기자\)\s*/,
  /^\([^)]{0,40}특파원\)\s*/,
  /^\[[^\]]{1,20}\|[^\]]{1,30}\]\s*/, // [제호 | 이름]
  /^\[A-Za-z0-9가-힣]{2,20}=[^\]]{0,30}기자\]\s*/, // [OSEN=장우영 기자]
  /^\[(?!단독|속보|특보|포토|영상|사진|그래픽|앵커|기자|인터뷰|현장|종합|분석|기획|칼럼|사설|르포|리포트|1보|2보|3보|속보|긴급|특징주|단독보도|르포|인터뷰)[가-힣A-Za-z0-9]{2,10}\]\s*/, // [파이낸셜뉴스] 같은 제호 표기
];

const BYLINE_TAIL = /^([가-힣]{2,4})\s*(?:기자|특파원|통신원)\s*\/?\s*/;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const EMAIL_ONLY = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/;

/** 문단 하나에서 바이라인을 걷어낸다 (사진 크레딧은 남긴다) */
function stripByline(t) {
  let out = String(t).trim();
  for (const re of BYLINE_LEAD) out = out.replace(re, '');

  // 문단 끝 이메일 — 남는 것이 이름·기자뿐이면 바이라인이라 통째로 버린다
  if (EMAIL.test(out) && new RegExp(EMAIL.source + '\\s*$').test(out)) {
    const rest = out.replace(new RegExp('\\s*' + EMAIL.source + '\\s*$'), '').trim();
    if (!rest) return '';
    if (rest.length <= 12 && /^[가-힣]{2,5}\s*(?:기자|특파원|통신원)?$/.test(rest)) return '';
    out = rest;
  }

  // "홍길동 기자" / "홍길동 기자 / 사진=…"
  const tail = out.match(BYLINE_TAIL);
  if (tail) {
    const rest = out.slice(tail[0].length).trim();
    if (!rest) return '';
    if (/^(?:사진|출처|자료)\s*[=|:]/.test(rest)) out = rest; // 사진 크레딧은 남긴다
  }
  return out.trim();
}

function isNoise(t) {
  if (!t) return true;
  if (NOISE_LINE.some((re) => re.test(t))) return true;
  if (EMAIL_ONLY.test(t)) return true;
  if (/^[가-힣]{2,4}\s*(?:기자|특파원|통신원)$/.test(t)) return true; // 이름만 남은 바이라인
  if (/^[\s·•\-—=*=~,.!?"'“”‘’()\[\]{}<>\/\\|]+$/.test(t)) return true; // 기호만 있는 줄
  if (/^(?:사진|이미지)\s*=\s*$/.test(t)) return true;
  return false;
}

// ── 사진 ────────────────────────────────────────────────────────────────
function attr(tag, name) {
  const m = String(tag).match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i')) ||
    String(tag).match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i'));
  return m ? decodeEntities(m[1]).trim() : '';
}

function imageSrc(tag) {
  // 지연 로딩(data-src) 우선 — src 에는 1x1 투명 GIF 가 들어 있는 경우가 있다
  const src = attr(tag, 'data-src') || attr(tag, 'data-original') || attr(tag, 'src');
  if (!src) return '';
  if (/^data:/i.test(src)) return '';
  if (/(?:spacer|blank|transparent|1x1)\.(?:gif|png)/i.test(src)) return '';
  return normalizeImageUrl(src);
}

function imageMarker(src, caption) {
  return `${PARA}${MARK}${src}@@${String(caption ?? '').replace(/\s*\n\s*/g, ' ')}@@${PARA}`;
}

// ── 본문 추출 ────────────────────────────────────────────────────────────
const CONTAINERS = [
  ['article', 'id\\s*=\\s*"dic_area"'],
  ['div', 'id\\s*=\\s*"newsct_article"'],
  ['div', 'id\\s*=\\s*"articeBody"'],
  ['div', 'id\\s*=\\s*"articleBodyContents"'],
  ['div', 'id\\s*=\\s*"articleBody"'],
  ['div', 'class\\s*=\\s*"[^"]*(?:article_body|newsct_article)[^"]*"'],
];

/** 기사 페이지 HTML 에서 본문 영역만 잘라 낸다(없으면 null) */
export function sliceArticleHtml(html) {
  const s = String(html ?? '');
  for (const [tag, attrPattern] of CONTAINERS) {
    const r = findElement(s, tag, attrPattern);
    if (r && r.innerEnd - r.innerStart > 80) return s.slice(r.innerStart, r.innerEnd);
  }
  return null;
}

/**
 * 본문 HTML(또는 기사 페이지 전체) → 블록 배열
 * @param {string} html
 * @param {{fallbackCaptions?: Map<string,string>|Record<string,string>}} [opts]
 */
export function extractBlocks(html, opts = {}) {
  if (typeof html !== 'string') throw new TypeError('extractBlocks: html 문자열이 필요합니다');
  let s = sliceArticleHtml(html) ?? html;
  s = s.replace(/\r\n?/g, '\n');

  // 관련기사·포토 목록 시작 표시가 있으면 그 앞까지만
  const cut = s.indexOf('<!--article_split-->');
  if (cut > 0) s = s.slice(0, cut);

  s = s.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of DROP_TAGS) {
    s = s.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
    s = s.replace(new RegExp(`<${tag}\\b[^>]*\\/>`, 'gi'), '');
  }

  // 사진을 먼저 마커로 바꾼다(사진 껍데기 div 를 지우기 전에)
  const captions = normalizeCaptionMap(opts.fallbackCaptions);
  s = replacePhotos(s, captions);

  for (const re of DROP_CLASS) s = removeElementsByClass(s, re);

  // 남은 낱개 <img>
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = imageSrc(tag);
    if (!src) return '';
    const alt = attr(tag, 'alt');
    const caption = lookupCaption(captions, src) || (/^[가-힣A-Za-z0-9]/.test(alt) ? alt : '');
    return imageMarker(src, tidyCaption(caption));
  });

  // 문단/줄 구분 — &#10; 같은 개행 문자 엔티티도 실제 줄바꿈으로 먼저 바꾼다
  s = s.replace(/&#(?:0*10|x0*a);/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|figure|figcaption|dd|dt)>/gi, PARA);
  s = s.replace(/<(?:p|div|li|tr|h[1-6]|blockquote|section|article|figure|figcaption|dd|dt)\b[^>]*>/gi, PARA);
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s.replace(/\u00a0/g, ' ');

  const blocks = [];
  for (const raw of s.split(/\n{2,}/)) {
    const chunk = raw.trim();
    if (!chunk) continue;

    if (chunk.includes(MARK)) {
      const re = new RegExp(`${MARK}([\\s\\S]*?)@@([\\s\\S]*?)@@`, 'g');
      const before = chunk.slice(0, chunk.indexOf(MARK));
      pushText(blocks, before);
      let m;
      while ((m = re.exec(chunk))) {
        const src = m[1].trim();
        if (src) pushImage(blocks, src, tidyCaption(m[2] || ''));
      }
      const after = chunk.slice(chunk.lastIndexOf('@@') + 2);
      pushText(blocks, after);
      continue;
    }

    // 남은 한 줄짜리 개행은 <br> 하나에서 온 것 — 크레딧·제보 줄을 따로 걷어낼 수 있게 나눈다
    for (const line of chunk.split('\n')) pushText(blocks, line);
  }
  return blocks;
}

/** 같은 사진이 두 번 들어오는 경우(썸네일·본문 중복)가 있어 src 기준으로 한 번만 남긴다 */
function pushImage(blocks, src, caption) {
  if (blocks.some((b) => b.type === 'image' && b.src === src)) return;
  blocks.push({ type: 'image', src, caption });
}

/**
 * 기사 페이지 HTML 하나에서 제목·언론사·본문 블록을 한 번에 뽑는다(수집기가 쓰는 형태)
 * @returns {{title:string, pressId:string, pressName:string, byline:string, blocks:Array, leadImage:string, hasArticleBody:boolean}}
 */
export function extractArticle(html, opts = {}) {
  const s = String(html ?? '');
  const titleRaw =
    elementText(s, 'h2', 'id\\s*=\\s*"title_area"') ||
    elementText(s, 'h3', 'id\\s*=\\s*"articleTitle"') ||
    metaContent(s, 'og:title');
  const pressName =
    elementText(s, 'span', 'class\\s*=\\s*"[^"]*media_end_head_top_press[^"]*"') ||
    elementText(s, 'a', 'class\\s*=\\s*"[^"]*media_end_head_top_logo[^"]*"');
  const byline = elementText(s, 'em', 'class\\s*=\\s*"[^"]*media_end_head_journalist_name[^"]*"');
  const article = sliceArticleHtml(s);
  const blocks = extractBlocks(s, opts);
  return {
    title: tidyText(decodeEntities(titleRaw)).replace(/\s+/g, ' '),
    pressId: '',
    pressName: tidyText(decodeEntities(pressName)).replace(/\s+/g, ' '),
    byline: tidyText(decodeEntities(byline)),
    blocks,
    leadImage: normalizeImageUrl(metaContent(s, 'og:image')),
    hasArticleBody: Boolean(article),
  };
}

/** 사진 묶음을 이미지 마커로 바꾼다 — 캡션(크레딧)은 그대로 보존 */
function replacePhotos(html, captions) {
  const tagRe = /<span\b[^>]*class\s*=\s*"[^"]*end_photo_org[^"]*"[^>]*>/gi;
  let out = html;
  for (let guard = 0; guard < 100; guard++) {
    tagRe.lastIndex = 0;
    const m = tagRe.exec(out);
    if (!m) break;
    const r = matchElement(out, 'span', m.index);
    const inner = out.slice(r.innerStart, r.innerEnd);
    const imgTag = (inner.match(/<img\b[^>]*>/i) ?? [''])[0];
    const src = imageSrc(imgTag);
    let caption = '';
    const desc = inner.match(/<em\b[^>]*class\s*=\s*"[^"]*img_desc[^"]*"[^>]*>([\s\S]*?)<\/em>/i) ||
      inner.match(/<span\b[^>]*class\s*=\s*"[^"]*img_desc[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    if (desc) caption = stripHtml(desc[1]);
    if (!caption) caption = lookupCaption(captions, src);
    if (!caption) {
      const alt = attr(imgTag, 'alt');
      if (/^[가-힣A-Za-z0-9]/.test(alt)) caption = alt;
    }
    const marker = src ? imageMarker(src, tidyCaption(caption)) : '';
    out = out.slice(0, r.start) + marker + out.slice(r.end);
  }
  return out;
}

function pushText(blocks, raw) {
  let t = tidyText(raw);
  if (!t) return;
  if (isNoise(t)) return;
  t = stripByline(t);
  t = tidyText(t);
  if (!t || isNoise(t)) return;
  blocks.push({ type: 'text', text: t });
}

function stripHtml(s) {
  return decodeEntities(String(s ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function metaContent(html, property) {
  const re = new RegExp(`<meta\\b[^>]*property\\s*=\\s*"${property}"[^>]*content\\s*=\\s*"([^"]*)"`, 'i');
  const re2 = new RegExp(`<meta\\b[^>]*content\\s*=\\s*"([^"]*)"[^>]*property\\s*=\\s*"${property}"`, 'i');
  const m = re.exec(html) || re2.exec(html);
  return m ? decodeEntities(m[1]).trim() : '';
}

function tidyCaption(s) {
  return tidyText(decodeEntities(String(s ?? ''))).replace(/\n+/g, ' ');
}

function normalizeCaptionMap(v) {
  if (!v) return new Map();
  if (v instanceof Map) return v;
  return new Map(Object.entries(v));
}

function lookupCaption(map, src) {
  if (!map.size || !src) return '';
  const name = String(src).split('/').pop().split('?')[0];
  return map.get(name) || map.get(String(src)) || '';
}

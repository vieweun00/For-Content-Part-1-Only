// 텍스트 지표 — 품질 게이트(lib/rewrite-quality.mjs)와 리라이트 병합(lib/rewrite-batch.mjs)이
// 같은 기준을 쓰도록 한 곳에 모아 둔다.
//
// 여기서 정의하는 것:
//   · 인용문 추출/제거 (따옴표 6종: " " · “ ” · ' ' · ‘ ’ · 「 」 · 『 』)
//   · 사진 크레딧 추출/제거 (사진=…, 사진 |…, 출처:…, ⓒ…)
//   · 비교용 정규화(한글·영문 소문자·숫자만)와 문자 2-gram Jaccard
//   · 문단 대응(경계) 측정

// ── 인용문 ────────────────────────────────────────────────────────────────
// 열고 닫는 짝을 명시해 한 패턴에 묶는다. 안쪽 길이는 1~2000자, 줄바꿈은 넘지 않는다.
const QUOTED_RE =
  /"[^"\n]{1,2000}"|“[^”\n]{1,2000}”|'[^'\n]{1,2000}'|‘[^’\n]{1,2000}’|「[^」\n]{1,2000}」|『[^』\n]{1,2000}』/g;

/** 본문에서 인용문을 모두 뽑는다. { raw, inner, quote } */
export function extractQuotes(s) {
  if (!s) return [];
  const out = [];
  for (const m of String(s).matchAll(QUOTED_RE)) {
    const raw = m[0];
    out.push({ raw, inner: raw.slice(1, -1), quote: raw[0] });
  }
  return out;
}

/** 인용문을 공백으로 지운다 (유사도 계산용 — 인용문은 원문 보존이 원칙이라 비교에서 뺀다) */
export function stripQuotes(s) {
  return String(s ?? '').replace(QUOTED_RE, ' ');
}

// ── 사진 크레딧 ───────────────────────────────────────────────────────────
// 사진=연합뉴스 / 사진 | MBC / 출처: OSEN / 사진제공|JYP / ⓒ연합뉴스 / /사진=MBC '결혼지옥'
const CREDIT_RES = [
  /(?:^|[\s/[(])(?:사진|이미지|사진제공|제공)\s*(?:=|:|｜|\|)\s*[^\n]{0,80}/g,
  /(?:^|[\s/[(])(?:출처|자료)\s*(?:=|:|｜)\s*[^\n]{0,80}/g,
  /(?:^|[\s/[(])ⓒ\s*[^\n]{0,80}/g,
  /(?:^|[\s/[(])copyright\s*ⓒ?[^\n]{0,80}/gi,
];

/** 본문에서 사진 크레딧 표기를 뽑는다 (보존 여부 점검용) */
export function extractCredits(s) {
  const out = [];
  const text = String(s ?? '');
  for (const re of CREDIT_RES) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const v = m[0].trim().replace(/^[\s/[(]+/, '');
      if (v) out.push(v);
    }
  }
  return out;
}

/** 사진 크레딧을 지운다 (유사도 계산용) */
export function stripCredits(s) {
  let out = String(s ?? '');
  for (const re of CREDIT_RES) out = out.replace(new RegExp(re.source, re.flags), ' ');
  return out;
}

// ── 비교용 정규화 / 2-gram ────────────────────────────────────────────────
/** 비교용 정규화: 한글·영문 소문자·숫자만 남긴다 (띄어쓰기·문장부호 무시) */
export function normalizeForCompare(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^0-9a-z가-힣]/g, '');
}

/** 문자열 → 문자 2-gram 개수 맵 */
export function bigramMap(s) {
  const t = normalizeForCompare(s);
  const m = new Map();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 두 2-gram 맵의 다중집합 Jaccard (min 교집합 / max 합집합) */
export function jaccardFromMaps(a, b) {
  let inter = 0;
  let union = 0;
  for (const [g, n] of a) {
    const m = b.get(g) ?? 0;
    inter += Math.min(n, m);
    union += Math.max(n, m);
  }
  for (const [g, n] of b) {
    if (!a.has(g)) union += n;
  }
  return union ? inter / union : 0;
}

/**
 * 유사도용 본문 문자열: 인용문·사진 크레딧을 지운 뒤 비교 가능한 형태로.
 * 2-gram 은 normalizeForCompare 를 거치므로 여기서는 제거만 한다.
 */
export function comparableText(s) {
  return stripCredits(stripQuotes(s));
}

/** 두 텍스트의 문자 2-gram Jaccard (인용문·사진 크레딧 제외) */
export function textSimilarity(a, b) {
  return jaccardFromMaps(bigramMap(comparableText(a)), bigramMap(comparableText(b)));
}

// ── 블록 도우미 ──────────────────────────────────────────────────────────
/** 텍스트 블록만 이어 붙인 본문 */
export function itemText(item, { includeImages = false } = {}) {
  const blocks = item?.blocks ?? [];
  const parts = [];
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (includeImages && b?.type === 'image') parts.push(b.caption ?? '');
  }
  return parts.join('\n');
}

/** 문단(텍스트 블록) 배열 */
export function paragraphs(item) {
  return (item?.blocks ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
    .map((b) => b.text.trim());
}

export function images(item) {
  return (item?.blocks ?? []).filter((b) => b?.type === 'image' && b.src);
}

/** 공백 제외 글자 수 */
export function nonSpaceLen(s) {
  return String(s ?? '').replace(/\s/g, '').length;
}

/**
 * 문단 대응: 결과 문단 i 가 원문 문단 몇 번과 가장 닮았는지(argmax) 구해,
 * 자기 자리(i)와 같으면 '경계가 그대로'로 센다.
 * @returns {{origCount:number,outCount:number,aligned:number,ratio:number,pairs:number[]}}
 */
export function paragraphAlignment(origParas, outParas) {
  const origMaps = origParas.map((p) => bigramMap(comparableText(p)));
  const pairs = [];
  let aligned = 0;
  for (let i = 0; i < outParas.length; i++) {
    const outMap = bigramMap(comparableText(outParas[i]));
    let best = -1;
    let bestScore = -1;
    for (let j = 0; j < origMaps.length; j++) {
      const score = containmentFromMaps(origMaps[j], outMap);
      if (score > bestScore) {
        bestScore = score;
        best = j;
      }
    }
    pairs.push(best);
    if (best === i) aligned++;
  }
  return {
    origCount: origParas.length,
    outCount: outParas.length,
    aligned,
    ratio: outParas.length ? aligned / outParas.length : 0,
    pairs,
  };
}

/** b 의 2-gram 중 a 에 있는 비율 (문단 포함관계) */
export function containmentFromMaps(a, b) {
  let total = 0;
  let hit = 0;
  for (const [g, n] of b) {
    total += n;
    hit += Math.min(n, a.get(g) ?? 0);
  }
  return total ? hit / total : 0;
}

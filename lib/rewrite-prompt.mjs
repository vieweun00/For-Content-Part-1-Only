// 리라이트 프롬프트 조립 + 모델 출력 파싱
//
// 프롬프트는 rewrite/RULES.md 전문을 그대로 넣고, 그 뒤에 이번 기사 1건과
// "끝내기 전에 품질 게이트로 자기 점검하고 불합격 랭크를 고쳐라"는 지시를 붙인다.
// (사후 적출보다 사전 지시가 싸다 — 스펙 4장 3단계)

const LIMIT = 200_000; // 프롬프트가 터무니없이 길어지는 것을 막는 상한

/** 기사 본문을 프롬프트용 텍스트로 (이미지는 src·캡션을 그대로 보여 준다) */
export function articleToPromptText(item) {
  const lines = [`제목: ${item.title ?? ''}`, ''];
  let img = 0;
  for (const b of item.blocks ?? []) {
    if (b.type === 'text') lines.push(b.text, '');
    else if (b.type === 'image') {
      img++;
      lines.push(`[사진${img}] src=${b.src}`, `캡션: ${b.caption || '(없음)'}`, '');
    }
  }
  return lines.join('\n').trim();
}

function splitRules(rulesText) {
  const s = String(rulesText ?? '');
  const idx = s.indexOf('■ 원문');
  // RULES.md 의 "■ 원문" 자리표시자 앞부분(규칙 전문)만 쓴다. 뒤에는 실제 기사를 붙인다.
  return (idx >= 0 ? s.slice(0, idx) : s).trim();
}

/**
 * 리라이트 프롬프트 1건.
 * @param {{rulesText:string, item:object, date?:string, time?:string, outPath:string, rawPath:string, images?:boolean}} p
 */
export function buildRewritePrompt({ rulesText, item, date, time, outPath, rawPath, images = false }) {
  const rules = splitRules(rulesText);
  const imageNote = images
    ? '- 원문 사진은 그대로 살린다: blocks 에 {"type":"image","src":"<원문 src 한 글자도 바꾸지 않고>","caption":"<원문 캡션(크레딧 포함) 그대로>"} 를 넣는다.'
    : '- 사진 블록은 넣지 않아도 된다(본문 텍스트만). 사진 캡션의 크레딧 문구를 본문에 옮겨 적지 않는다.';

  const prompt = `${rules}

■ 이번 작업
- 아래 [원문] 기사 1건만 리라이트한다. 배치 ${date ?? ''} ${time ?? ''} · ${item.rank}위.
- 위 규칙 전문을 그대로 따른다. 특히 문체 규칙 (가)(나)(다)를 어기지 않는다.

■ 출력 형식 (아래 JSON 하나만 출력한다. 설명·코드블록 표시 없이)
{
  "title": "리라이트 제목",
  "titleAlt": ["대안 제목 1", "대안 제목 2"],
  "blocks": [
    {"type": "text", "text": "문단"},
    {"type": "text", "added": true, "text": "규칙 12에 따라 추가한 배경 1문장(확인된 사실)"},
    {"type": "image", "src": "원문 src", "caption": "원문 캡션"}
  ]
}
${imageNote}
- 추가한 문장(규칙 12)만 "added": true 를 붙인다. (추가하지 않아도 된다)
- 따옴표 인용문·자살예방 안내 문구·사진 크레딧은 원문 그대로.

■ 마치기 전 자기 점검 (필수)
1) 이 결과를 ${outPath} 에 저장했다고 가정하고, 아래 명령으로 품질 게이트를 돌린다.
     node lib/rewrite-quality.mjs --file ${outPath} --raw ${rawPath}
2) 게이트가 불합격(✗)을 낸 랭크는 그 항목을 고쳐 다시 저장하고, 통과할 때까지 반복한다.
   특히 다음을 스스로 계산해 확인한다(명령을 실행할 수 없는 환경이면 이 기준으로 직접 점검).
   - 유사도: 인용문·사진 크레딧을 뺀 원문 대비 문자 2-gram Jaccard 가 0.5 이하(목표 0.45 이하)
   - 분량: 원문 글자 수의 50% 이상
   - 자리표시자(__REST__, TODO, [확인 필요], 빈 문단) 0개
   - 문단 개수·경계가 원문과 1:1로 대응하지 않을 것(문단을 합치거나 나눠 재편)
   - 금지 표현 (가)(나)(다) 중 원문에 없던 것이 새로 2개 이상 생기지 않을 것
   - 원문의 따옴표 인용문이 한 글자도 바뀌지 않고 모두 들어 있을 것
3) 점검을 통과한 JSON 만 최종 출력한다.

■ 원문
"""
${articleToPromptText(item)}
"""`;

  if (prompt.length > LIMIT) throw new Error(`프롬프트가 너무 깁니다 (${prompt.length}자)`);
  return prompt;
}

/** 품질 게이트 불합격 항목을 고치게 하는 재작성 프롬프트 */
export function buildRepairPrompt({ rulesText, item, previous, report, outPath, rawPath, images = false }) {
  const problems = (report?.failures ?? [])
    .map((f) => `- [${f.code}] ${f.message}`)
    .join('\n');
  return `${buildRewritePrompt({ rulesText, item, date: '', time: '', outPath, rawPath, images })}

■ 직전 출력 (품질 게이트 불합격)
${JSON.stringify(previous, null, 1).slice(0, 12_000)}

■ 불합격 사유 — 이 항목만 고쳐 전체 JSON 을 다시 출력한다
${problems || '- (사유 없음)'}
- 인용문은 원문 그대로 두고, 문장 어순·문단 구성만 다시 손본다. 사실·수치·고유명사는 바꾸지 않는다.`;
}

// ── 출력 파싱 ────────────────────────────────────────────────────────────
function stripFences(text) {
  return String(text ?? '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
}

/** 텍스트에서 첫 번째 균형 잡힌 JSON 객체를 꺼낸다 */
function extractJsonObject(text) {
  const s = stripFences(text);
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizeBlocks(rawBlocks) {
  const out = [];
  for (const b of Array.isArray(rawBlocks) ? rawBlocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') {
      const text = String(b.text ?? '').trim();
      if (!text) continue;
      out.push(b.added ? { type: 'text', text, added: true } : { type: 'text', text });
    } else if (b.type === 'image') {
      const src = String(b.src ?? '').trim();
      if (!src) continue;
      out.push({ type: 'image', src, caption: String(b.caption ?? '').trim() });
    }
  }
  return out;
}

/** "제목: … / 대안 제목: … / 본문: …" 형태(규칙 문서의 출력 형식) 폴백 파서 */
function parseLegacyFormat(text, item) {
  const s = stripFences(text);
  const titleM = s.match(/^\s*제목\s*[:：]\s*(.+)$/m);
  const altM = s.match(/^\s*대안\s*제목\s*[:：]\s*(.+)$/m);
  const bodyM = s.match(/^\s*본문\s*[:：]\s*([\s\S]+)$/m);
  if (!titleM || !bodyM) return null;
  const titleAlt = altM
    ? altM[1]
        .split(/\s*[\/|·]\s*|\s*\d\)\s*/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 2)
    : [];
  const paras = bodyM[1]
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const blocks = paras.map((p) => ({ type: 'text', text: p }));
  // 원문 이미지가 있으면 자리만 남겨 --images 병합이 붙일 수 있게 한다
  return { rank: item.rank, title: titleM[1].trim(), titleAlt, blocks };
}

/**
 * 모델 출력 → rewritten 항목. JSON 우선, 실패하면 "제목/대안 제목/본문" 형식으로 재시도.
 * @throws {Error} 둘 다 실패하면
 */
export function parseRewriteOutput(text, item) {
  const json = extractJsonObject(text);
  if (json && json.title && Array.isArray(json.blocks)) {
    const blocks = normalizeBlocks(json.blocks);
    if (!blocks.length) throw new Error('모델 출력에 본문 블록이 없습니다');
    const titleAlt = (Array.isArray(json.titleAlt) ? json.titleAlt : [])
      .map((t) => String(t ?? '').trim())
      .filter(Boolean)
      .slice(0, 2);
    return { rank: item.rank, title: String(json.title).trim(), titleAlt, blocks };
  }
  const legacy = parseLegacyFormat(text, item);
  if (legacy) return legacy;
  throw new Error(`모델 출력을 해석하지 못했습니다 (앞부분: ${String(text).slice(0, 120).replace(/\s+/g, ' ')})`);
}

// ── 사진 블록 병합 (--images) ─────────────────────────────────────────────
/**
 * 원문 이미지 블록을 리라이트 결과에 보존한다.
 *  · 결과에 이미 이미지가 있으면 src 기준으로 캡션(크레딧)만 원문에서 채운다.
 *  · 없으면 원문에서의 상대 위치(앞에 있던 텍스트 블록 비율)에 맞춰 끼워 넣는다.
 */
export function mergeOriginalImages(rawItem, outItem) {
  const rawBlocks = rawItem.blocks ?? [];
  const rawImages = rawBlocks.filter((b) => b.type === 'image' && b.src);
  if (!rawImages.length) return outItem;

  const outImages = outItem.blocks.filter((b) => b.type === 'image');
  if (outImages.length) {
    const bySrc = new Map(rawImages.map((b) => [b.src, b]));
    const blocks = outItem.blocks.map((b) => {
      if (b.type !== 'image') return b;
      const src = bySrc.get(b.src);
      return src && !b.caption ? { ...b, caption: src.caption ?? '' } : b;
    });
    return { ...outItem, blocks };
  }

  const totalText = rawBlocks.filter((b) => b.type === 'text').length || 1;
  const anchors = []; // {afterOutIndex, image}
  let seenText = 0;
  for (const b of rawBlocks) {
    if (b.type === 'text') seenText++;
    else if (b.type === 'image' && b.src) {
      const frac = seenText / totalText;
      anchors.push({ frac, image: { type: 'image', src: b.src, caption: b.caption ?? '' } });
    }
  }
  const outTextCount = outItem.blocks.filter((b) => b.type === 'text').length;
  const insertAt = anchors.map((a) => Math.min(outTextCount - 1, Math.max(0, Math.round(a.frac * outTextCount) - 1)));

  const blocks = [];
  let textIdx = -1;
  const pending = new Map(); // out index → images to append after
  anchors.forEach((a, i) => {
    const at = insertAt[i];
    if (!pending.has(at)) pending.set(at, []);
    pending.get(at).push(a.image);
  });
  for (const b of outItem.blocks) {
    blocks.push(b);
    if (b.type === 'text') {
      textIdx++;
      for (const img of pending.get(textIdx) ?? []) blocks.push(img);
    }
  }
  // 원문 첫 텍스트보다 앞에 있던 사진은 맨 앞에
  const head = pending.get(-1) ?? [];
  return { ...outItem, blocks: [...head, ...blocks] };
}

// 리라이트 AI 호출 — Anthropic / OpenAI / Google Gemini 를 같은 인터페이스로 부른다.
//
// 키는 환경변수로만 받는다(파일·인자에 남기지 않는다). 저장소 루트의 `.env` 는
// lib/env.mjs 가 채운다(이미 있는 환경변수는 덮어쓰지 않는다).
//   ANTHROPIC_API_KEY  → https://api.anthropic.com/v1/messages
//   OPENAI_API_KEY     → https://api.openai.com/v1/chat/completions
//   GEMINI_API_KEY     → https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent
//                        (키는 x-goog-api-key 헤더로 보낸다 — AQ.… 새 인증 키와 AIza… 키 모두 지원)
//
// 우선순위: --provider > ANTHROPIC_API_KEY > OPENAI_API_KEY > GEMINI_API_KEY
//   (여러 키가 있으면 앞의 것을 쓴다. Gemini 를 쓰려면 --provider gemini)
//
// 과부하(429/5xx)는 지수 백오프(+지터)로 다시 시도하고,
// 인증 오류(401/403, Gemini 의 API_KEY_INVALID)는 재시도하지 않는다 — 만료된 키는 기다린다고 풀리지 않는다.
//
// Gemini 무료 티어는 분당 요청 수가 낮다(2.5-flash 기준 분당 10회).
//   · 요청 시작 간격을 GEMINI_MIN_INTERVAL_MS(기본 6500ms)로 벌리고 동시에 1건만 보낸다.
//     유료 키라면 GEMINI_MIN_INTERVAL_MS=0 으로 끈다.
//   · 일일 한도(429 …PerDay)는 기다려도 오늘 안 풀리므로 QuotaExceededError 로 바로 알린다.

export class AuthError extends Error {}
export class RateLimitError extends Error {}
export class QuotaExceededError extends Error {}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_MODELS = {
  anthropic: 'claude-opus-5', // 스펙 0장에서 정한 모델 (REWRITE_MODEL 로 덮어쓸 수 있다)
  openai: 'gpt-4.1',
  gemini: 'gemini-2.5-flash', // 무료 티어에서 쓸 수 있는 기본 모델
};

export const PROVIDERS = ['anthropic', 'openai', 'gemini'];

export const KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function firstNonEmpty(...values) {
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s) return s;
  }
  return null;
}

/** 설정된 키만 보고 provider 를 고른다 (키가 없으면 null). auto-cycle 의 사전 점검도 이걸 쓴다. */
export function detectProvider(env = process.env) {
  for (const p of PROVIDERS) if (firstNonEmpty(env[KEY_ENV[p]])) return p;
  return null;
}

/** --provider 또는 환경변수로 provider/키/모델을 정한다 */
export function resolveProvider({ provider, model, env = process.env } = {}) {
  const p = provider ?? detectProvider(env);
  if (!p) {
    return {
      ok: false,
      message:
        '리라이트 API 키가 없습니다. ANTHROPIC_API_KEY · OPENAI_API_KEY · GEMINI_API_KEY 중 하나를 설정하고 다시 실행하세요.\n' +
        '  예) GEMINI_API_KEY=AIza... node lib/rewrite-batch.mjs --dir data/2026-12-01/0030\n' +
        '  (저장소 루트의 .env 파일에 넣어도 됩니다 — 실행할 때 자동으로 읽습니다)\n' +
        '  (파이프라인만 시험하려면 --mock — API 를 부르지 않고 가짜 결과로 청크·병합·이어쓰기를 점검합니다)',
    };
  }
  if (!PROVIDERS.includes(p)) {
    return { ok: false, message: `알 수 없는 provider: ${p} (${PROVIDERS.join(' · ')})` };
  }
  const apiKey = firstNonEmpty(env[KEY_ENV[p]]);
  if (!apiKey) return { ok: false, message: `provider=${p} 인데 ${KEY_ENV[p]} 가 없습니다.` };

  const model_ = firstNonEmpty(
    model,
    p === 'gemini' ? env.GEMINI_MODEL : null,
    env.REWRITE_MODEL,
    DEFAULT_MODELS[p],
  );
  const conn = { ok: true, provider: p, apiKey, model: model_ };
  if (p === 'gemini') conn.baseUrl = firstNonEmpty(env.GEMINI_API_BASE) ?? GEMINI_BASE;
  return conn;
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);

// ── Gemini 무료 티어 페이싱 ──────────────────────────────────────────────
// 요청 "시작" 간격을 벌리고 동시에 1건만 나가게 하는 직렬 게이트.
const geminiGate = { tail: Promise.resolve(), lastStart: 0 };

async function waitGeminiSlot(intervalMs) {
  const prev = geminiGate.tail;
  let release;
  geminiGate.tail = new Promise((r) => {
    release = r;
  });
  await prev;
  try {
    const wait = geminiGate.lastStart + intervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    geminiGate.lastStart = Date.now();
  } finally {
    release();
  }
}

function geminiIntervalMs(req) {
  if (req.minIntervalMs != null) return Math.max(0, Number(req.minIntervalMs) || 0);
  const env = Number(process.env.GEMINI_MIN_INTERVAL_MS);
  return Number.isFinite(env) && env >= 0 ? env : 6_500;
}

function geminiUrl(conn) {
  const base = String(conn.baseUrl ?? GEMINI_BASE).replace(/\/+$/, '');
  const model = String(conn.model).replace(/^models\//, ''); // --model models/gemini-… 도 받아 준다
  return `${base}/models/${encodeURIComponent(model)}:generateContent`;
}

/** 서버가 알려 주는 재시도 대기(Retry-After 헤더 · Gemini retryDelay/"retry in 37s") */
function retryAfterMsFrom(res, text) {
  const header = Number(res.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return header * 1000;
  const m =
    String(text ?? '').match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/) ??
    String(text ?? '').match(/retry in (\d+(?:\.\d+)?)\s*s/i);
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

/**
 * 한 번의 모델 호출.
 * @param {{provider:string, apiKey:string, model:string, baseUrl?:string}} conn
 * @param {{system?:string, prompt:string, maxTokens?:number, temperature?:number, tries?:number, timeoutMs?:number,
 *          retryBaseMs?:number, maxWaitMs?:number, minIntervalMs?:number, log?:(s:string)=>void}} req
 * @returns {Promise<string>} 모델이 낸 텍스트
 */
export async function callModel(conn, req) {
  const isGemini = conn.provider === 'gemini';
  const tries = req.tries ?? (isGemini ? 6 : 4);
  const baseWaitMs = req.retryBaseMs ?? (isGemini ? 5_000 : 2_000);
  const capMs = req.maxWaitMs ?? (isGemini ? 60_000 : 30_000);
  const log = req.log ?? (() => {});
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await callOnce(conn, req);
    } catch (err) {
      lastErr = err;
      if (err instanceof AuthError || err instanceof QuotaExceededError) throw err;
      if (!(err instanceof RateLimitError) || attempt === tries) throw err;
      const base = err.retryAfterMs ?? baseWaitMs * 2 ** (attempt - 1);
      const waitMs = Math.min(capMs, base) + Math.round(Math.min(capMs, base) * 0.2 * Math.random());
      log(`    … ${err.message} — ${Math.round(waitMs / 1000)}초 뒤 재시도 (${attempt}/${tries - 1})`);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

async function callOnce(conn, req) {
  const timeoutMs = req.timeoutMs ?? 240_000;
  const maxTokens = req.maxTokens ?? 8_000;
  const headers = { 'content-type': 'application/json' };
  const temperature = req.temperature ?? 0.4;
  let url;
  let body;

  if (conn.provider === 'anthropic') {
    url = ANTHROPIC_URL;
    headers['x-api-key'] = conn.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: conn.model,
      max_tokens: maxTokens,
      temperature,
      messages: [{ role: 'user', content: req.prompt }],
    };
    if (req.system) body.system = req.system;
  } else if (conn.provider === 'openai') {
    url = OPENAI_URL;
    headers.authorization = `Bearer ${conn.apiKey}`;
    body = {
      model: conn.model,
      max_tokens: maxTokens,
      temperature,
      messages: [
        ...(req.system ? [{ role: 'system', content: req.system }] : []),
        { role: 'user', content: req.prompt },
      ],
    };
  } else if (conn.provider === 'gemini') {
    url = geminiUrl(conn);
    // 키는 URL 쿼리(?key=)가 아니라 x-goog-api-key 헤더로 보낸다.
    // AI Studio 의 새 인증 키(AQ.…)와 기존 AIza… 키 모두 이 헤더로 인증된다.
    headers['x-goog-api-key'] = conn.apiKey;
    // 2.5-flash 는 사고(thinking) 토큰이 출력 한도를 잡아먹는다 — 리라이트에는 끈다.
    // (2.5-pro 등 사고를 끌 수 없는 모델에는 이 필드를 보내지 않는다)
    const generationConfig = { maxOutputTokens: maxTokens, temperature };
    if (/^gemini-2\.5-flash/i.test(conn.model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    body = {
      contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
      generationConfig,
      // 뉴스에는 범죄·재난·성적 표현이 섞인다 — 기본값보다 한 단계 느슨하게 두어 헛차단을 줄인다.
      safetySettings: [
        'HARM_CATEGORY_HARASSMENT',
        'HARM_CATEGORY_HATE_SPEECH',
        'HARM_CATEGORY_SEXUALLY_EXPLICIT',
        'HARM_CATEGORY_DANGEROUS_CONTENT',
      ].map((category) => ({ category, threshold: 'BLOCK_ONLY_HIGH' })),
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    await waitGeminiSlot(geminiIntervalMs(req));
  } else {
    throw new Error(`지원하지 않는 provider: ${conn.provider}`);
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const snippet = text.slice(0, 300);
    if (res.status === 401 || res.status === 403 || /API_KEY_INVALID|API key not valid|invalid api key/i.test(text)) {
      throw new AuthError(`인증 실패 HTTP ${res.status} — 키를 확인하세요 (${snippet})`);
    }
    if (res.status === 429 && /PerDay|per day|daily limit|GenerateRequestsPerDay/i.test(text)) {
      throw new QuotaExceededError(
        `일일 요청 한도를 다 썼습니다 HTTP 429 (${snippet}) — 내일 다시 실행하거나 유료 키를 쓰세요.`,
      );
    }
    if (RETRY_STATUS.has(res.status)) {
      const err = new RateLimitError(`과부하 HTTP ${res.status}`);
      const wait = retryAfterMsFrom(res, text);
      if (wait) err.retryAfterMs = wait;
      throw err;
    }
    throw new Error(`API 오류 HTTP ${res.status}: ${snippet}`);
  }

  const json = await res.json();
  if (conn.provider === 'anthropic') {
    const parts = (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text);
    if (!parts.length) throw new Error('모델 응답이 비어 있습니다 (anthropic)');
    return parts.join('\n');
  }
  if (conn.provider === 'openai') {
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error('모델 응답이 비어 있습니다 (openai)');
    return content;
  }

  // Gemini: candidates[0].content.parts[].text (사고 파트는 뺀다)
  const cand = json.candidates?.[0];
  const parts = (cand?.content?.parts ?? [])
    .filter((part) => typeof part.text === 'string' && !part.thought)
    .map((part) => part.text);
  if (!parts.length) {
    const why = cand?.finishReason ?? json.promptFeedback?.blockReason ?? '이유 없음';
    throw new Error(`모델 응답이 비어 있습니다 (gemini · ${why})`);
  }
  if (cand?.finishReason === 'MAX_TOKENS') {
    throw new Error('모델 출력이 토큰 한도에서 잘렸습니다 (gemini · MAX_TOKENS) — 기사를 더 작게 나눠 다시 실행하세요.');
  }
  return parts.join('\n');
}

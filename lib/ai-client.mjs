// 리라이트 AI 호출 — Anthropic / OpenAI 를 같은 인터페이스로 부른다.
//
// 키는 환경변수로만 받는다(파일·인자에 남기지 않는다).
//   ANTHROPIC_API_KEY  → https://api.anthropic.com/v1/messages
//   OPENAI_API_KEY     → https://api.openai.com/v1/chat/completions
//
// 과부하(429/500/502/503/529)는 지수 백오프로 다시 시도하고,
// 인증 오류(401/403)는 재시도하지 않는다 — 만료된 키는 기다린다고 풀리지 않는다.

export class AuthError extends Error {}
export class RateLimitError extends Error {}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

export const DEFAULT_MODELS = {
  anthropic: 'claude-opus-5', // 스펙 0장에서 정한 모델 (REWRITE_MODEL 로 덮어쓸 수 있다)
  openai: 'gpt-4.1',
};

/** --provider 또는 환경변수로 provider/키/모델을 정한다 */
export function resolveProvider({ provider, model, env = process.env } = {}) {
  const p =
    provider ??
    (env.ANTHROPIC_API_KEY ? 'anthropic' : env.OPENAI_API_KEY ? 'openai' : null);
  if (!p) {
    return {
      ok: false,
      message:
        '리라이트 API 키가 없습니다. ANTHROPIC_API_KEY 또는 OPENAI_API_KEY 를 설정하고 다시 실행하세요.\n' +
        '  예) ANTHROPIC_API_KEY=sk-ant-... node lib/rewrite-batch.mjs --dir data/2026-12-01/0030\n' +
        '  (파이프라인만 시험하려면 --mock — API 를 부르지 않고 가짜 결과로 청크·병합·이어쓰기를 점검합니다)',
    };
  }
  if (p === 'anthropic') {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) return { ok: false, message: 'provider=anthropic 인데 ANTHROPIC_API_KEY 가 없습니다.' };
    return { ok: true, provider: p, apiKey, model: model ?? env.REWRITE_MODEL ?? DEFAULT_MODELS.anthropic };
  }
  if (p === 'openai') {
    const apiKey = env.OPENAI_API_KEY;
    if (!apiKey) return { ok: false, message: 'provider=openai 인데 OPENAI_API_KEY 가 없습니다.' };
    return { ok: true, provider: p, apiKey, model: model ?? env.REWRITE_MODEL ?? DEFAULT_MODELS.openai };
  }
  return { ok: false, message: `알 수 없는 provider: ${p} (anthropic 또는 openai)` };
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);

/**
 * 한 번의 모델 호출.
 * @param {{provider:string, apiKey:string, model:string}} conn
 * @param {{system?:string, prompt:string, maxTokens?:number, temperature?:number, tries?:number, timeoutMs?:number, log?:(s:string)=>void}} req
 * @returns {Promise<string>} 모델이 낸 텍스트
 */
export async function callModel(conn, req) {
  const tries = req.tries ?? 4;
  const log = req.log ?? (() => {});
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await callOnce(conn, req);
    } catch (err) {
      lastErr = err;
      if (err instanceof AuthError) throw err;
      if (!(err instanceof RateLimitError) || attempt === tries) throw err;
      const waitMs = err.retryAfterMs ?? Math.min(30_000, 2_000 * 2 ** (attempt - 1));
      log(`    … ${err.message} — ${Math.round(waitMs / 1000)}초 뒤 재시도 (${attempt}/${tries - 1})`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function callOnce(conn, req) {
  const timeoutMs = req.timeoutMs ?? 240_000;
  const maxTokens = req.maxTokens ?? 8_000;
  const headers = { 'content-type': 'application/json' };
  let url;
  let body;

  if (conn.provider === 'anthropic') {
    url = ANTHROPIC_URL;
    headers['x-api-key'] = conn.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: conn.model,
      max_tokens: maxTokens,
      temperature: req.temperature ?? 0.4,
      messages: [{ role: 'user', content: req.prompt }],
    };
    if (req.system) body.system = req.system;
  } else if (conn.provider === 'openai') {
    url = OPENAI_URL;
    headers.authorization = `Bearer ${conn.apiKey}`;
    body = {
      model: conn.model,
      max_tokens: maxTokens,
      temperature: req.temperature ?? 0.4,
      messages: [
        ...(req.system ? [{ role: 'system', content: req.system }] : []),
        { role: 'user', content: req.prompt },
      ],
    };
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
    if (res.status === 401 || res.status === 403) {
      throw new AuthError(`인증 실패 HTTP ${res.status} — 키를 확인하세요 (${text.slice(0, 200)})`);
    }
    if (RETRY_STATUS.has(res.status)) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const err = new RateLimitError(`과부하 HTTP ${res.status}`);
      if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterMs = retryAfter * 1000;
      throw err;
    }
    throw new Error(`API 오류 HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  const json = await res.json();
  if (conn.provider === 'anthropic') {
    const parts = (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text);
    if (!parts.length) throw new Error('모델 응답이 비어 있습니다 (anthropic)');
    return parts.join('\n');
  }
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error('모델 응답이 비어 있습니다 (openai)');
  return content;
}

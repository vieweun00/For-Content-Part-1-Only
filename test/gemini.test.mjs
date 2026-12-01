#!/usr/bin/env node
// Gemini(무료 API) 지원 시험 — 네트워크·실제 키 없이 돈다.
//
//   node test/gemini.test.mjs
//
//  · provider 선택: GEMINI_API_KEY 만 있어도 gemini 로 잡힌다 (ANTHROPIC > OPENAI > GEMINI)
//  · Gemini REST 요청 모양(URL·contents·systemInstruction·generationConfig·안전설정)
//  · 키는 URL 쿼리(?key=)가 아니라 x-goog-api-key 헤더 — AQ.… 새 인증 키와 AIza… 키 모두
//  · 응답 파싱(parts 이어붙이기) · 빈 응답/MAX_TOKENS 오류
//  · 429 재시도(백오프) · 인증 오류(400 API_KEY_INVALID) 재시도 안 함 · 일일 한도 즉시 중단
//  · 무료 티어 요청 간격(직렬 게이트)
//  · .env 로더 (기존 환경변수 우선)
//  · 실행 진입점(rewrite-batch --dry-run · auto-cycle --dry-run)이 Gemini 키를 인식하는지
//  · auto-cycle 은 키가 없으면 리라이트 직전에 멈춘다(수집 뒤 낭비 없음)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'test', 'tmp', 'gemini');
const NODE = process.execPath;
const SAMPLE = path.join(ROOT, 'data', '2026-12-01', '0053');

const {
  resolveProvider,
  detectProvider,
  callModel,
  AuthError,
  RateLimitError,
  QuotaExceededError,
} = await import('../lib/ai-client.mjs');
const { loadEnvFile } = await import('../lib/env.mjs');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

// ── 가짜 Gemini 서버 ─────────────────────────────────────────────────────
const okText = (text) => ({
  candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
});

async function startServer() {
  const state = {
    requests: [],
    responder: () => ({ status: 200, body: okText('기본 응답') }),
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => {
      raw += d;
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        /* 본문 없음 */
      }
      const rec = { url: req.url, method: req.method, at: Date.now(), body, headers: req.headers };
      state.requests.push(rec);
      let out;
      try {
        out = state.responder(rec, state);
      } catch (err) {
        out = { status: 500, body: { error: { message: String(err) } } };
      }
      const payload = typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {});
      res.writeHead(out.status ?? 200, {
        'content-type': 'application/json',
        ...(out.headers ?? {}),
      });
      res.end(payload);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    state,
    port,
    baseUrl: `http://127.0.0.1:${port}/v1beta`,
    close: () => new Promise((r) => server.close(r)),
  };
}

const srv = await startServer();
const conn = (over = {}) => ({
  provider: 'gemini',
  apiKey: 'test-key',
  model: 'gemini-2.5-flash',
  baseUrl: srv.baseUrl,
  ...over,
});
const NO_ENV = {}; // 빈 환경 — process.env 를 섞지 않는다

// ── 1. provider 선택 ────────────────────────────────────────────────────
console.log('\n[provider 선택]');

await test('GEMINI_API_KEY 만 있으면 gemini / gemini-2.5-flash 로 잡힌다', () => {
  const r = resolveProvider({ env: { GEMINI_API_KEY: 'g-test' } });
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'gemini');
  assert.equal(r.model, 'gemini-2.5-flash');
  assert.equal(r.apiKey, 'g-test');
  assert.match(r.baseUrl, /generativelanguage\.googleapis\.com\/v1beta$/);
});

await test('우선순위는 ANTHROPIC > OPENAI > GEMINI (빈 문자열 키는 없는 것으로 본다)', () => {
  assert.equal(detectProvider({ GEMINI_API_KEY: 'g' }), 'gemini');
  assert.equal(detectProvider({ ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: 'g' }), 'gemini');
  assert.equal(detectProvider({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g' }), 'anthropic');
  assert.equal(detectProvider({ OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g' }), 'openai');
  assert.equal(detectProvider({}), null);
  assert.equal(resolveProvider({ env: { OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g' } }).provider, 'openai');
});

await test('--provider gemini · --model · GEMINI_MODEL · REWRITE_MODEL 로 모델을 바꾼다', () => {
  const env = { GEMINI_API_KEY: 'g' };
  assert.equal(resolveProvider({ provider: 'gemini', model: 'gemini-2.5-pro', env }).model, 'gemini-2.5-pro');
  assert.equal(resolveProvider({ provider: 'gemini', env: { ...env, GEMINI_MODEL: 'gemini-2.5-flash-lite' } }).model, 'gemini-2.5-flash-lite');
  assert.equal(resolveProvider({ provider: 'gemini', env: { ...env, REWRITE_MODEL: 'gemini-2.0-flash' } }).model, 'gemini-2.0-flash');
  // --model 이 가장 세다
  assert.equal(
    resolveProvider({ provider: 'gemini', model: 'gemini-2.5-pro', env: { ...env, GEMINI_MODEL: 'x' } }).model,
    'gemini-2.5-pro',
  );
});

await test('provider=gemini 인데 키가 없으면 안내, 모르는 provider 는 목록을 보여 준다', () => {
  const noKey = resolveProvider({ provider: 'gemini', env: NO_ENV });
  assert.equal(noKey.ok, false);
  assert.match(noKey.message, /GEMINI_API_KEY/);
  const bad = resolveProvider({ provider: 'gemini-pro', env: { GEMINI_API_KEY: 'g' } });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /anthropic · openai · gemini/);
  const none = resolveProvider({ env: NO_ENV });
  assert.equal(none.ok, false);
  assert.match(none.message, /ANTHROPIC_API_KEY · OPENAI_API_KEY · GEMINI_API_KEY/);
});

// ── 2. 요청 모양 · 응답 파싱 ────────────────────────────────────────────
console.log('\n[Gemini REST 호출]');

await test('URL·본문(contents·systemInstruction·generationConfig·안전설정)이 맞고 parts 를 이어붙인다', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({
    status: 200,
    body: { candidates: [{ content: { parts: [{ text: '첫 문단' }, { text: '둘째 문단' }] }, finishReason: 'STOP' }] },
  });
  const text = await callModel(conn(), { prompt: '기사 원문', system: '규칙', minIntervalMs: 0 });
  assert.equal(text, '첫 문단\n둘째 문단');
  assert.equal(srv.state.requests.length, 1);
  const req = srv.state.requests[0];
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1beta/models/gemini-2.5-flash:generateContent');
  assert.equal(req.url.includes('key='), false, 'URL 에 키를 넣지 않는다');
  assert.equal(req.headers['x-goog-api-key'], 'test-key');
  assert.equal(req.body.contents[0].role, 'user');
  assert.equal(req.body.contents[0].parts[0].text, '기사 원문');
  assert.equal(req.body.systemInstruction.parts[0].text, '규칙');
  assert.equal(req.body.generationConfig.maxOutputTokens, 8000);
  assert.equal(req.body.generationConfig.temperature, 0.4);
  assert.deepEqual(req.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.equal(req.body.safetySettings.length, 4);
  assert.equal(req.body.safetySettings[0].threshold, 'BLOCK_ONLY_HIGH');
});

await test('--model models/gemini-… 처럼 models/ 접두어가 붙어도 URL 이 깨지지 않는다', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({ status: 200, body: okText('ok') });
  await callModel(conn({ model: 'models/gemini-2.5-flash' }), { prompt: 'p', minIntervalMs: 0 });
  assert.equal(srv.state.requests[0].url, '/v1beta/models/gemini-2.5-flash:generateContent');
});

await test('AI Studio 의 새 인증 키(AQ.…)도 x-goog-api-key 헤더로 그대로 전달된다', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({ status: 200, body: okText('ok') });
  // 실제 키 모양(AQ. + 임의 문자열)만 흉내 낸 가짜 값 — 비밀키 스캐너가 진짜 키로 보지 않게 짧게 둔다.
  const aqKey = 'AQ.test-placeholder-key';
  await callModel(conn({ apiKey: aqKey }), { prompt: 'p', minIntervalMs: 0 });
  const req = srv.state.requests[0];
  assert.equal(req.headers['x-goog-api-key'], aqKey);
  assert.equal(req.url, '/v1beta/models/gemini-2.5-flash:generateContent');
  assert.equal(req.headers.authorization, undefined, 'Authorization 헤더는 쓰지 않는다');
});

await test('2.5-flash 가 아닌 모델에는 thinkingConfig 를 보내지 않는다', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({ status: 200, body: okText('ok') });
  await callModel(conn({ model: 'gemini-2.5-pro' }), { prompt: 'p', minIntervalMs: 0 });
  assert.equal(srv.state.requests[0].body.generationConfig.thinkingConfig, undefined);
});

await test('빈 응답은 finishReason 을 담아 오류, MAX_TOKENS 는 잘림 오류', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({ status: 200, body: { candidates: [{ finishReason: 'SAFETY' }] } });
  await assert.rejects(() => callModel(conn(), { prompt: 'p', minIntervalMs: 0 }), /gemini · SAFETY/);

  srv.state.responder = () => ({
    status: 200,
    body: { candidates: [{ content: { parts: [{ text: '{"title"' }] }, finishReason: 'MAX_TOKENS' }] },
  });
  await assert.rejects(() => callModel(conn(), { prompt: 'p', minIntervalMs: 0 }), /MAX_TOKENS/);
});

// ── 3. 과부하 · 인증 · 한도 ─────────────────────────────────────────────
console.log('\n[재시도 · 오류 구분]');

await test('429 는 지수 백오프로 다시 시도해 성공한다', async () => {
  srv.state.requests = [];
  srv.state.responder = (rec, s) =>
    s.requests.length === 1
      ? { status: 429, body: { error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } } }
      : { status: 200, body: okText('재시도 성공') };
  const text = await callModel(conn(), { prompt: 'p', minIntervalMs: 0, retryBaseMs: 5, maxWaitMs: 20, log: () => {} });
  assert.equal(text, '재시도 성공');
  assert.equal(srv.state.requests.length, 2);
});

await test('500 이 계속되면 tries 만큼 시도하고 RateLimitError 로 끝난다', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({ status: 503, body: { error: { message: 'overloaded' } } });
  await assert.rejects(
    () => callModel(conn(), { prompt: 'p', tries: 3, minIntervalMs: 0, retryBaseMs: 5, maxWaitMs: 20, log: () => {} }),
    (err) => err instanceof RateLimitError,
  );
  assert.equal(srv.state.requests.length, 3);
});

await test('키 오류(400 API_KEY_INVALID)는 재시도하지 않고 AuthError', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({
    status: 400,
    body: {
      error: {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
      },
    },
  });
  await assert.rejects(() => callModel(conn(), { prompt: 'p', minIntervalMs: 0, retryBaseMs: 5 }), (err) => err instanceof AuthError);
  assert.equal(srv.state.requests.length, 1);
});

await test('일일 한도(429 …PerDay)는 기다려도 안 풀리므로 한 번에 QuotaExceededError', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({
    status: 429,
    body: {
      error: {
        code: 429,
        message:
          "You exceeded your current quota. Quota exceeded for quota metric 'Generate requests per day per project per model' (GenerateRequestsPerDayPerProjectPerModel-FreeTier).",
        status: 'RESOURCE_EXHAUSTED',
        details: [{ retryDelay: '7s' }],
      },
    },
  });
  await assert.rejects(
    () => callModel(conn(), { prompt: 'p', minIntervalMs: 0, retryBaseMs: 5 }),
    (err) => err instanceof QuotaExceededError && /일일/.test(err.message),
  );
  assert.equal(srv.state.requests.length, 1);
});

await test('Retry-After 헤더가 있으면 그 시간을 존중한다', async () => {
  srv.state.requests = [];
  srv.state.responder = (rec, s) =>
    s.requests.length === 1
      ? { status: 429, headers: { 'retry-after': '1' }, body: { error: { message: 'slow down' } } }
      : { status: 200, body: okText('ok') };
  const started = Date.now();
  await callModel(conn(), { prompt: 'p', minIntervalMs: 0, retryBaseMs: 5 });
  assert.ok(Date.now() - started >= 900, `Retry-After 1초를 기다렸어야 한다 (${Date.now() - started}ms)`);
  assert.equal(srv.state.requests.length, 2);
});

await test('무료 티어 간격: 동시에 불러도 요청 시작이 minIntervalMs 만큼 벌어진다', async () => {
  srv.state.requests = [];
  srv.state.responder = () => ({ status: 200, body: okText('ok') });
  await Promise.all([
    callModel(conn(), { prompt: 'a', minIntervalMs: 80 }),
    callModel(conn(), { prompt: 'b', minIntervalMs: 80 }),
  ]);
  assert.equal(srv.state.requests.length, 2);
  const gap = srv.state.requests[1].at - srv.state.requests[0].at;
  assert.ok(gap >= 60, `간격이 ${gap}ms — 80ms 이상이어야 한다`);
});

// ── 4. .env 로더 ────────────────────────────────────────────────────────
console.log('\n[.env 로더]');

await test('.env 를 읽고, 이미 있는 환경변수는 덮어쓰지 않는다', async () => {
  const dir = path.join(TMP, 'env');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, '.env');
  fs.writeFileSync(
    file,
    [
      '# 주석',
      'GEMINI_API_KEY="AIza-quoted"',
      'OPENAI_API_KEY=sk-plain # 뒤 주석',
      "export REWRITE_MODEL='gemini-2.5-flash-lite'",
      'EMPTY_VALUE=',
    ].join('\n'),
    'utf8',
  );

  const saved = { GEMINI_API_KEY: process.env.GEMINI_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY, REWRITE_MODEL: process.env.REWRITE_MODEL, EMPTY_VALUE: process.env.EMPTY_VALUE, KEEP_ME: process.env.KEEP_ME };
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.REWRITE_MODEL;
  delete process.env.EMPTY_VALUE;
  process.env.KEEP_ME = 'from-shell';
  const file2 = path.join(dir, 'keep.env');
  fs.writeFileSync(file2, 'KEEP_ME=from-file\nGEMINI_API_KEY=from-file\n', 'utf8');

  try {
    assert.equal(loadEnvFile(file), true);
    assert.equal(process.env.GEMINI_API_KEY, 'AIza-quoted');
    assert.equal(process.env.OPENAI_API_KEY, 'sk-plain');
    assert.equal(process.env.REWRITE_MODEL, 'gemini-2.5-flash-lite');
    assert.equal(process.env.EMPTY_VALUE, '');
    loadEnvFile(file2);
    assert.equal(process.env.KEEP_ME, 'from-shell');
  } finally {
    for (const k of ['KEEP_ME']) delete process.env[k];
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

await test('없는 파일은 조용히 넘어간다', () => {
  assert.equal(loadEnvFile(path.join(TMP, '없는파일.env')), false);
});

// ── 5. 실행 진입점이 Gemini 키를 인식하는가 ─────────────────────────────
console.log('\n[진입점 인식]');

function run(args, env) {
  try {
    const stdout = execFileSync(NODE, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 60_000,
      env: { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', ENV_FILE: path.join(TMP, 'none.env'), ...env },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return { code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
  }
}

await test('rewrite-batch --dry-run 이 GEMINI_API_KEY 만으로 gemini 모드를 보여 준다', () => {
  const r = run([path.join('lib', 'rewrite-batch.mjs'), '--dir', SAMPLE, '--dry-run'], { GEMINI_API_KEY: 'AIza-test' });
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /모드: gemini\/gemini-2\.5-flash/);
});

await test('auto-cycle --dry-run 이 GEMINI_API_KEY 만으로 AI: gemini/… 를 보여 준다', () => {
  const r = run([path.join('auto-cycle.mjs'), '--dry-run', '--data', path.join(TMP, 'data'), '--site', path.join(TMP, 'site')], { GEMINI_API_KEY: 'AIza-test' });
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /AI: gemini\/gemini-2\.5-flash/);
});

await test('auto-cycle 은 키가 없으면 리라이트 직전에 멈춘다(수집·낭비 없이 종료 코드 2)', async () => {
  const dir = path.join(TMP, 'nokey');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const r = run(
    [
      path.join('auto-cycle.mjs'),
      '--use-batch', SAMPLE,
      '--data', path.join(dir, 'data'),
      '--site', path.join(dir, 'site'),
      '--quiet',
    ],
    {},
  );
  assert.equal(r.code, 2, `종료 코드 ${r.code}\n${r.stderr}\n${r.stdout}`);
  assert.match(r.stderr, /리라이트 API 키가 없습니다/);
  const history = fs.existsSync(path.join(dir, 'data', 'auto-cycle-history.jsonl'))
    ? fs.readFileSync(path.join(dir, 'data', 'auto-cycle-history.jsonl'), 'utf8')
    : '';
  assert.match(history, /"status":"failed"/);
});

// ── 결과 ────────────────────────────────────────────────────────────────
await srv.close();
await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});

console.log(`\n결과: ${passed} 통과 / ${failures.length} 실패`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f.name}: ${f.message}`);
  process.exit(1);
}

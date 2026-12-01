# fastview-content1-news — 콘텐츠1파트 · 네이버 뉴스 랭킹 AI 리라이트

네이버 뉴스 **'많이 본 랭킹'**(`https://m.news.naver.com/rankingList`)에서 30건을 수집해 리라이트하고,
원문과 리라이트본을 좌우로 비교해 복사해 가는 **콘텐츠1파트 전용** 사내 도구.
`fastview-ai-news`(대구지사·네이버 엔터 수집)와 **완전히 독립**해서 돈다 — 폴더·데이터·사이트·스케줄 모두 따로다.

이 저장소는 **1단계(샘플링) · 2단계(배치 자동화) · 3단계(품질 게이트) · 4단계(사이트) · 5단계(배포) · 6단계(자동 실행)** 까지 구현돼 있다.

## 요구사항

- Node.js 18 이상 (전역 `fetch` 사용, 추가 의존성 없음 — `npm install` 불필요)

## 실행

```bash
node collect.mjs --limit 30          # 30건 수집 → data/<날짜>/<HHMM>/raw.json  (중복은 자동 스킵)
node lib/rewrite-batch.mjs --dir data/<날짜>/<HHMM>     # 5청크 병렬 리라이트 → rewritten.json
node lib/rewrite-quality.mjs --batch data/<날짜>/<HHMM> # 배치 전체 품질 점검
node lib/build-site.mjs              # data/** → site/data.js
node serve.mjs                       # http://localhost:4173  미리보기 (Ctrl+C 로 종료)
node publish.mjs --dry-run           # 5단계: 빌드·배포 점검만 (Vercel CLI 없어도 됨)
node publish.mjs                     # 5단계: 빌드 → Vercel 프로덕션 배포
node auto-cycle.mjs --mock           # 6단계: 수집 없이 파이프라인 점검
node auto-cycle.mjs --publish        # 6단계: 수집→리라이트→검증→빌드→배포 (스케줄러가 부르는 것)
node test/selftest.mjs               # 2·3단계 회귀 시험 20개 (네트워크·API 키 없이)
node test/site-four.test.mjs         # 4단계 사이트 시험 29개 (복사·필터·통계·로컬 동기화·스키마)
node test/cycle-five-six.test.mjs    # 5·6단계 시험 15개 (헤더·배포·락·스톨·파이프라인)
node test/gemini.test.mjs            # Gemini(무료 키) 지원 시험 19개 (선택·재시도·한도·간격·.env)
```

## 2단계 — 배치 자동화

### `collect.mjs` (수집)

| 옵션 | 뜻 |
|---|---|
| `--limit N` | 받을 기사 수 (기본 **30**) |
| `--date YYYY-MM-DD` | 랭킹 기준일 (기본: 오늘, 서울) |
| `--out DIR` | 데이터 루트 (기본 `data`) |
| `--delay MS` | 요청 사이 간격 (기본 350ms) |
| `--max-presses N` | 후보를 더 볼 때 최대 언론사 수 (기본 12) |
| `--no-dedupe` | 중복 건너뛰기 끄기 |
| `--json` | 마지막 줄에 기계용 결과 한 줄 |
| `--quiet` | 진행 로그 없이 |

**어디서 어떻게 뽑나**

1. `https://m.news.naver.com/rankingList` 를 그대로 받아 파싱한다(`lib/ranking-list.mjs`).
   화면에는 **언론사별 랭킹 박스 5개 × 5건 = 25건**이 실린다(화면이 새로고침마다 다른 5개 언론사를 보여 준다).
2. 25건으로 모자라면 그 언론사들의 **언론사별 랭킹 페이지**(`https://media.naver.com/press/<id>/ranking?type=popular`)에서
   **6위~20위**를 받아 채운다. 그래도 모자라면 랭킹 화면에 실린 다른 언론사를 `--max-presses` 까지 더 본다.
3. 순서는 **언론사 1위끼리 → 2위끼리 …**(`interleaveByPress`). 한 언론사가 배치를 독차지하지 않으면서
   합친 목록에서도 인기순이 유지된다. 각 항목에는 `pressRank`(그 언론사 안에서의 순위)가 함께 남는다.
4. 본문은 `https://n.news.naver.com/article/<oid>/<aid>` 에서 받아 `lib/extract-article.mjs` 로 블록을 만든다.

**중복 스킵**

- `data/<날짜>/` 폴더 **전체**의 `raw.json` 에서 기사 고유 id(`<oid>/<aid>`)를 모아, 이미 받은 기사는 본문 요청조차 하지 않는다(리라이트 비용 절반). `--no-dedupe` 로 끈다.
- 중복을 건너뛰느라 `--limit` 이 모자라면 다음 후보(다음 순위·다음 언론사)로 이어서 채운다.
- 새 기사가 0건이면 `raw.json` 을 쓰지 않는다(빈 배치를 만들지 않는다).
- 같은 분에 다시 돌아도 기존 배치를 덮어쓰지 않는다 — `<HHMM>-2` 폴더로 저장한다. 배치 id(`<날짜>_<폴더>`)가 바뀌면 복사 기록이 끊어지기 때문이다.

**예절**

- 요청 사이 `--delay`(기본 350ms) 만큼 쉰다. 한 번 돌면 대략 `1 + 언론사 수 + 수집 건수` 회(30건이면 ~36회).
- `429 Too Many Requests`·`5xx`·타임아웃은 지수 백오프로 다시 시도(1.5s → 6s → 13.5s). 한 기사가 실패하면 로그만 남기고 다음 후보로 넘어간다.
- 모바일 Safari User-Agent 와 `Referer: https://m.news.naver.com/rankingList` 를 붙인다.

### `lib/rewrite-batch.mjs` (리라이트)

| 옵션 | 뜻 |
|---|---|
| `--dir data/YYYY-MM-DD/HHMM` | 배치 폴더 (필수) |
| `--chunk-size 6` | 청크 크기. 30건이면 **1-6 / 7-12 / 13-18 / 19-24 / 25-30** 5청크 |
| `--concurrency 5` | 동시에 돌릴 청크 수 |
| `--only 1-6` | 지정한 청크만 실행 |
| `--images` | 원문 사진 블록(src + 캡션 크레딧)을 리라이트본에 병합 |
| `--no-quality` | 품질 게이트 생략 (`--mock` 파이프라인 시험용) |
| `--repair N` | 게이트 불합격 시 재작성 횟수 (기본 1) |
| `--force` | 완료된 랭크도 다시 |
| `--dry-run` | 계획만 출력 |
| `--mock` | API 없이 가짜 결과 (청크·병합·이어쓰기 점검) |
| `--provider/--model` | `anthropic`/`openai`/`gemini`, 모델명 (기본 `claude-opus-5`, Gemini는 `gemini-2.5-flash`, `REWRITE_MODEL`·`GEMINI_MODEL`로 덮어쓰기) |

동작

1. 청크는 서로 독립으로 **병렬** 실행되고, 각자 결과를 `rewritten.part-<시작>-<끝>.json`에 쓴다.
   (병렬로 같은 `rewritten.json`을 쓰면 서로 덮어쓴다 — 병합은 마지막에 한 번만)
2. **항목 하나가 끝날 때마다 part 파일을 갱신**한다 → 도중에 죽어도 mtime으로 진행이 보이고 살릴 수 있다.
3. **이어쓰기**: 이미 있는 `rewritten.json` + `rewritten.part-*.json`을 읽어 **빠진 랭크와 게이트 불합격 랭크만** 다시 만든다.
4. 마지막에 한 번 병합해 `rewritten.json`을 쓰고, 게이트 불합격은 최종본에서 뺀다(재작성 큐로 남김).
5. 실행 결과는 `rewrite-last-run.json`에 남는다(`pending`/`generated`/`failed`/`merge`).

AI 호출

- `ANTHROPIC_API_KEY` · `OPENAI_API_KEY` · `GEMINI_API_KEY` 중 하나로 실제 API를 부른다. 키가 없으면 안내와 함께 **종료 코드 2**로 끝난다.
- 여러 키가 있으면 우선순위는 `ANTHROPIC → OPENAI → GEMINI`. Gemini를 쓰려면 `--provider gemini`(또는 Gemini 키만 둔다).
- Gemini는 Node 내장 `fetch`로 REST API(`models/<모델>:generateContent`)를 직접 부른다. 추가 설치 없음.
- **무료 티어 배려**: 요청 시작 간격을 `GEMINI_MIN_INTERVAL_MS`(기본 6500ms, 2.5-flash 분당 10회 기준)로 벌리고 동시에 1건만 보낸다. `429`·`5xx`는 지수 백오프(+지터, 서버가 준 `Retry-After`/`retryDelay` 우선)로 다시 시도한다. 유료 키면 `GEMINI_MIN_INTERVAL_MS=0`.
- **일일 한도**(429 `…PerDay`)는 기다려도 오늘 안 풀리므로 재시도 없이 멈추고 **종료 코드 4** — 이미 끝난 청크는 남아 다음 실행이 이어서 간다.
- 2.5-flash는 사고(thinking)를 꺼서(`thinkingBudget: 0`) 출력 토큰을 본문에 쓴다. 다른 모델에는 이 설정을 보내지 않는다.
- 인증 오류(401/403, Gemini의 `API_KEY_INVALID`)는 재시도 없이 즉시 중단(종료 코드 3).
- 프롬프트에는 `rewrite/RULES.md` **전문**과 함께 "끝내기 전에 `node lib/rewrite-quality.mjs --file … --raw …`로 자기 점검하고 불합격 랭크를 고쳐라"는 지시가 들어간다. 게이트도 파이프라인에서 한 번 더 돌리고, 불합격이면 `--repair` 횟수만큼 사유를 붙여 재작성시킨다.
- ⚠ `--mock` 결과는 원문을 그대로 쓰므로 **유사도 게이트에서 당연히 불합격**한다. 파이프라인 시험은 `--mock --no-quality`로 한다.

### API 키 설정 — 환경변수 또는 `.env`

`lib/rewrite-batch.mjs`와 `auto-cycle.mjs`는 저장소 루트의 `.env`를 자동으로 읽는다(이미 설정된 환경변수가 우선). `.env`는 `.gitignore`에 있어 커밋되지 않는다.

```bash
# .env — 무료 Gemini 키 하나면 된다
GEMINI_API_KEY=AIza...
# REWRITE_MODEL=gemini-2.5-flash   # 모델 바꾸기
# GEMINI_MIN_INTERVAL_MS=6500      # 유료 키면 0
# ANTHROPIC_API_KEY=sk-ant-...     # 다른 provider도 같은 파일에
```

## 3단계 — 품질 게이트 (`lib/rewrite-quality.mjs`)

```bash
node lib/rewrite-quality.mjs --file data/.../rewritten.part-1-6.json --raw data/.../raw.json   # 단건/청크
node lib/rewrite-quality.mjs --batch data/2026-12-01/0030                                       # 배치 전체
node lib/rewrite-quality.mjs --batch data/2026-12-01/0030 --prune                               # 불합격 제거 → 재작성 큐
```

| # | 항목 | 판정 | 코드 |
|---|---|---|---|
| 1 | 유사도 | 인용문·사진 크레딧을 뺀 원문↔결과 문자 2-gram Jaccard `> 0.5` 불합격 (목표 `<= 0.45`, 넘으면 경고) | `similarity` |
| 2 | 분량 | 원문 글자 수(공백 제외)의 `50%` 미만 불합격 | `length` |
| 3 | 자리표시자 | `__REST__`, `TODO`, `[확인 필요]`, 이하 생략, 빈 블록·빈 제목, 프롬프트 템플릿 잔여, 2문장 요약 | `placeholder`, `summary` |
| 4 | 문단구조 | 문단 개수가 같고 경계가 1:1 대응(자기 자리 일치 70% 이상)이면 불합격 | `paragraph_structure` |
| 5 | 문체 | `RULES.md` (가)(나)(다) 정규식이 **원문에 없다가 새로 2개 이상** 생기면 불합격 | `style` |
| 6 | 인용문 | 원문의 따옴표 인용문(`"…"`, `“…”`, `'…'`, `‘…’`, `「…」`, `『…』`)이 그대로 있는지 (따옴표 종류 변경은 경고) | `quote` |

경고(불합격 아님): 사진 크레딧 누락, 이미지 블록 소실, 대안 제목 부족, 목표 유사도 초과, 금지 표현 1개.

- `--prune`: 불합격 항목을 해당 파일(배치 모드는 `rewritten.json` + part 전부)에서 지우고, 같은 폴더 `rewrite-queue.json`에 재작성 대기 랭크를 남긴다. 지운 자리는 다음 `rewrite-batch` 실행이 "빠진 랭크"로 보고 채운다.
- 배치 모드는 `quality-report.json`을 남긴다. 아직 리라이트가 없는 랭크는 `미작성`으로만 세고 불합격으로 치지 않는다(`--require-complete` 를 주면 미작성도 실패).
- 종료 코드: `0` 불합격 없음 · `1` 불합격 있음(`--prune`이면 제거까지 마친 뒤 1) · `2` 사용법/파일 오류.

## 4단계 — 사이트 (로그인 · 복사 기록 · 월별 통계)

`site/index.html` 한 파일이 전부다(프레임워크·빌드 도구 없음). 읽는 데이터는 `site/data.js` 하나이고,
Supabase 는 **로그인**과 **누가 복사했나**에만 쓴다.

```bash
node lib/build-site.mjs   # data/** → site/data.js
node serve.mjs            # http://localhost:4173  (site/ 그대로 서빙)
```

### 화면

| 위치 | 내용 |
|---|---|
| 왼쪽 | 배치(날짜·시간대) 목록 — `네이버 랭킹` 배지, `완료 n/m`, 그 배치의 복사 건수 |
| 가운데 | 기사 목록 — **언론사 배지**·`리라이트 완료/대기` 배지, 기사별 **복사 배지(이름·시각)**, **`복사 안 한 글만` 토글**, 완료/복사 카운트 |
| 오른쪽 | 리라이트 제목(+제목만 복사) · 대안 제목 2종(각각 복사 버튼) · **원문/리라이트 나란히 비교**(원문 쪽에 `언론사 n위`) · 추가한 문장 파란색 · 이미지·크레딧 |
| 상단 | **📋 본문 복사**(서식 HTML+평문 동시 복사 + 기록) · **📊 월별 통계** · 로그인 사용자/로그아웃 |

- 📋 복사는 `navigator.clipboard.write([ClipboardItem])` 로 `text/html` 과 `text/plain` 을 함께 넣는다(워드·CMS 양쪽 대응).
- 복사하면 `copies` 에 행이 생기고 그 기사에 "✔ 누가 · 언제" 배지가 붙는다. **내 복사 취소**도 그 자리에서 된다.
- Realtime(`postgres_changes` on `copies`) 구독 — 다른 팀원이 가져가면 새로고침 없이 배지가 붙는다.
  같은 기사를 두 사람이 중복으로 쓰는 걸 막는 게 이 기능의 존재 이유다.
- **월별 통계**: 월 선택(기본 이번 달) → 복사/취소/순증/참여 팀원/배치 소화율 KPI, 팀원별 막대+표, 일별 추이 막대, 배치별 소화율(리라이트 대비 복사 비율), **CSV 내려받기**.

### Supabase 셋업 — 프로젝트 · 계정 · 스키마 · 설정

`fastview-ai-news` 와 **다른 프로젝트**를 쓴다(같은 프로젝트를 쓰면 두 파트의 복사 기록이 섞인다).

1. **프로젝트 만들기** — [supabase.com](https://supabase.com) → New project (리전은 `ap-northeast-2` 서울 권장).
2. **계정 만들기** — Authentication → Users → **Add user** → 이메일·비밀번호 입력, **Auto Confirm User** 체크.
   회원가입 화면은 없다. 팀원 수만큼 관리자가 만들어 준다. (Sign In / Email provider 는 기본값 그대로 두면 된다)
3. **스키마 실행** — SQL Editor 에 `supabase/schema.sql` **전문**을 붙여넣고 Run. 여러 번 실행해도 안전하다.
   `copies`(현재 복사 상태) · `copy_events`(복사/취소 이력, 통계 원천) 두 테이블과 RLS·Realtime publication 이 만들어진다.
4. **사이트 설정** — Settings → API 의 `Project URL` 과 `anon public` 키를 `site/config.js` 에 넣는다.

```js
// site/config.js
window.APP_CONFIG = {
  supabaseUrl: "https://xxxxxxxx.supabase.co",
  supabaseAnonKey: "eyJhbGciOiJIUzI1NiIs...",   // anon(public) 키만. service_role 은 절대 금지
};
```

> ⚠ `service_role` 키는 절대 넣지 않는다. `config.js` 는 사이트에 그대로 배포되는 공개 파일이다.
> anon 키는 공개되어도 되고, 실제 접근 제어는 RLS 가 한다(로그인 사용자 전체 읽기 / 쓰기는 자기 것만).

### 로컬 미리보기 모드 (키 없이 전체 기능 체험)

`site/config.js` 의 두 값이 비어 있으면 사이트는 **로컬 미리보기 모드**로 바로 뜬다.

- 복사 기록·이력을 `localStorage`(`fvc1:copies:v1`, `fvc1:events:v1`)에 남긴다 → 새로고침해도 유지.
- 상단 **팀원 전환** 드롭다운으로 박혜은·김지훈·이서연·정민수 를 오가며 "다른 사람이 가져간" 배지를 그대로 볼 수 있다.
- 브라우저 탭을 두 개 열어 두면 `storage` 이벤트로 서로의 복사가 즉시 반영된다(Realtime 대신).
- 키를 넣는 순간 같은 화면이 로그인 게이트 + Supabase 모드로 바뀐다. UI·복사·필터·통계 로직은 동일하다.

### 테이블 두 벌인 이유

| 테이블 | 쓰임 | 취소하면 |
|---|---|---|
| `copies` | 지금 누가 가져갔나(배지·"복사 안 한 글만" 필터) | 그 행을 **지운다** |
| `copy_events` | 복사/취소를 누른 사실의 이력 | **남긴다**(append-only) |

**통계는 반드시 `copy_events` 로 낸다.** 현재 상태만 보면 취소분과 중복분이 통계에서 사라진다.
RLS 는 "로그인한 사람은 전부 읽기, 쓰기는 자기 것만"이고, 이력 테이블에는 수정·삭제 정책을 두지 않았다.

### 시험

`node test/site-four.test.mjs` — 사이트 안의 순수 로직 블록(`/* CORE:START */`~`/* CORE:END */`)을 그대로 떼어내
node 에서 돌린다. 복사 페이로드, 복사 배지, `복사 안 한 글만` 필터, 취소 반영, KST 월 귀속, 월별 집계(팀원·일별·배치 소화율),
두 탭 동기화(멱등 병합), CSV 이스케이프, `supabase/schema.sql` 의 컬럼·인덱스·RLS·Realtime 문장을 검사한다.

## 5단계 — 배포 (Vercel)

### `site/vercel.json` — 검색 차단이 먼저다

| 규칙 | 내용 |
|---|---|
| `X-Robots-Tag: noindex, nofollow` | 모든 경로(`/(.*)`) |
| `Cache-Control: no-store, max-age=0` | `/data.js`, `/config.js` (새 배치가 즉시 보여야 한다) |
| `cleanUrls: true` | `/index.html` → `/` |
| `site/robots.txt` | `User-agent: *` / `Disallow: /` — 헤더와 이중으로 막는다 |

사내 전용이고 원문 저작권이 걸려 있으므로 검색엔진에 절대 올라가면 안 된다. `noindex` 헤더와 `robots.txt` 둘 다 둔다.

### `publish.mjs`

| 옵션 | 뜻 |
|---|---|
| (없음) | 빌드 → `vercel --prod --yes` → 결과 URL·`data/last-publish.json` 기록 |
| `--dry-run` | 빌드 + 점검만. Vercel CLI·로그인 없이도 성공(배포 안 함) |
| `--build-only` | `site/data.js` 빌드만 |
| `--no-build` | 기존 `site/data.js` 그대로 배포 |
| `--data` · `--site` · `--out` | 경로 지정 |
| `--project NAME` | Vercel 프로젝트 이름(`--name`) — 콘텐츠1파트는 **새 프로젝트**를 만든다 |
| `--vercel PATH` | CLI 경로 직접 지정 (기본 `vercel` → 없으면 `npx --yes vercel`) |

- `vercel` 이 PATH 에 있으면 그대로, 없으면 `npx --yes vercel` 로 부른다.
- `VERCEL_TOKEN` 이 있으면 `--token` 으로 넘긴다 — 스케줄러·CI 무인 배포용.
- 기록 `data/last-publish.json`: `{deployedAt, url, mode, batches:[{id,count,doneCount}], files, vercelConfigOk, configEmpty, durationMs}`. `data/` 는 git 에 올리지 않는다.
- `--dry-run` 은 `site/config.js` 가 비어 있으면 “로컬 미리보기 모드로 배포되어 로그인 게이트가 없다” 고 경고한다. 운영 전에 Supabase 키를 채운다.

**왜 git push 로 data.js 를 배포하지 않나** — 원문 기사(`data/`)와 빌드 산출물(`site/data.js`)은 저작권 때문에 저장소에 올리지 않는다(`.gitignore`). 그래서 데이터 배포는 저장소를 거치지 않고 `site/` 폴더를 Vercel 에 직접 올린다. 코드 변경은 평소처럼 `git push` 로 따로 나가므로 **데이터 배포와 기능 배포의 분리**는 그대로다.

### Vercel 연결 (최초 1회)

1. `npm i -g vercel` (또는 `npx vercel`)
2. `vercel login`
3. `cd site && vercel link` → **새 프로젝트**를 만든다(대구지사 사이트와 다른 프로젝트). 또는 `node publish.mjs --project fastview-content1-news`
4. `node publish.mjs --dry-run` 으로 점검 → `node publish.mjs`
5. Vercel 프로젝트 설정에서 **Deployment Protection** 을 켜 두고 콘텐츠1파트 팀원을 초대한다(사이트 로그인 게이트와 별개).

`site/data.js` 는 `.gitignore` 대상이라 Vercel 의 Git 자동배포에는 잡히지 않는다 — 배포는 `publish.mjs`(또는 `auto-cycle.mjs --publish`)가 한다.

## 6단계 — 자동 실행 (`auto-cycle.mjs`)

한 번 부르면 한 사이클을 끝까지 한다. 스케줄러는 이 파일만 부른다.

```
collect.mjs  →  lib/rewrite-batch.mjs  →  lib/rewrite-quality.mjs --prune  →  lib/build-site.mjs  →  (--publish) publish.mjs
   수집          5청크 병렬·이어쓰기           불합격 제거(+선택 재작성 1회)        site/data.js               Vercel
```

- 수집 신규 0건이면 거기서 끝난다(빈 배치를 만들지 않는다). 종료 코드 0.
- `--retry-failed`: 게이트 불합격이 있으면 `rewrite-batch` 를 한 번 더 돌려 빠진 랭크를 채우고 다시 점검한다.
- `--mock`: API 없이 리라이트를 가짜로 돌린다. 이때 게이트는 **점검만** 하고(전부 불합격으로 나오는 게 정상) 배포를 막지 않는다.
- **AI 키 사전 점검**: 리라이트 직전에 키/모델을 확정한다. `GEMINI_API_KEY`만 있어도 `gemini/gemini-2.5-flash`로 잡혀 그대로 실행되고, 키가 없으면 수집·리라이트를 낭비하지 않고 안내와 함께 **종료 코드 2**로 끝난다. `--dry-run`은 `AI: gemini/gemini-2.5-flash`처럼 먼저 보여 준다.

| 옵션 | 기본 | 뜻 |
|---|---|---|
| `--publish` | 꺼짐 | 빌드 후 `publish.mjs` 로 배포 |
| `--limit N` | 30 | 수집 건수 |
| `--images` · `--model` · `--provider` | | `rewrite-batch` 로 그대로 전달 |
| `--retry-failed` | 꺼짐 | 불합격 시 재작성 1회 |
| `--no-prune` | 꺼짐 | 불합격을 지우지 않고 보고만 |
| `--stale-minutes N` | 15 | 산출이 이 시간 동안 없으면 무진행 |
| `--first-output-minutes N` | 30 | 첫 산출 기한 |
| `--max-minutes N` | 90 | 사이클 전체 상한 |
| `--poll-seconds N` | 30 | 진행 확인 주기 |
| `--use-batch DIR` | | 수집을 건너뛰고 이 배치로 시작(재시도·점검) |
| `--skip-rewrite` | 꺼짐 | 리라이트를 건너뛰고 게이트·빌드만 |
| `--force` | 꺼짐 | 살아 있는 내 락도 정리(중복 실행 위험) |
| `--dry-run` · `--json` · `--quiet` · `--no-notify` | | 계획만 / 결과 JSON / 조용히 / 알림 끄기 |

종료 코드: `0` 성공(또는 새 기사 0건) · `1` 파이프라인·배포 실패 · `2` 사용법·AI 키 없음 · `3` 인증 만료 · `4` 이미 실행 중 · `5` 무진행·시간 초과.
(리라이트가 Gemini **일일 한도**로 멈추면 이력 `status: "quota-exceeded"`, 알림과 함께 종료 코드 1 — 다음 날 이어서 실행된다.)

### 단일 실행 락 — `data/.auto-cycle.lock`

- `O_EXCL`(`fs.open(..., 'wx')`)로 만들고 `{pid, startedAt, stage, script, cmd}` 를 적는다. 단계가 바뀔 때마다 `stage` 를 갱신한다.
- 이미 있으면 **PID 가 살아 있고 그 명령줄이 정말 `auto-cycle.mjs` 인지** 확인한다(`/proc/<pid>/cmdline`, macOS `ps`, Windows `Get-CimInstance`). 절대 경로까지 본다 — PID 재사용이나 옆 프로젝트(`fastview-ai-news`)의 같은 파일명 때문에 이중 실행·영구 대기가 되는 걸 막는다.
- 살아 있는 우리 사이클이면 즉시 **종료 코드 4** 로 끝난다. 죽은 PID·남의 PID·깨진 파일이면 로그를 남기고 지운 뒤 진행한다. `--force` 는 살아 있는 락도 정리한다.
- 정상 종료·오류·SIGINT/SIGTERM 어느 쪽이든 락을 지운다.

### 진행 감시 · 이상 감지

- 리라이트가 도는 동안 `rewritten.part-*.json` 의 mtime 을 `--poll-seconds` 마다 본다.
  - `--stale-minutes`(15) 동안 새 산출이 없으면 **stall**
  - `--first-output-minutes`(30) 안에 첫 산출이 없으면 **first-output**
  - `--max-minutes`(90) 를 넘으면 **timeout**
- 감지하면 `SIGKILL` 로 **프로세스 트리 전체**를 죽인다(detached 프로세스 그룹 → 자식 서브에이전트까지). 이미 쓴 part 는 남아 다시 돌리면 이어서 간다.
- 종료 코드 5 + 이력에 `status: "stalled"`, `reason` + 데스크톱 알림(`lib/notify.mjs`).
- **인증 만료(401/403)** 는 재시도로 풀리지 않는다: `rewrite-batch` 가 종료 코드 3 을 주면 즉시 중단하고 `data/.auth-expired` 플래그를 남긴 뒤 알림. 키를 갱신한 뒤 다시 돌리면 성공 시 플래그를 지운다.

### 실행 이력 — `data/auto-cycle-history.jsonl`

한 사이클당 한 줄(append-only). 자식 stdout 은 넣지 않는다.

```json
{"id":"2026-12-01T08:00:03+09:00#1234","startedAt":"…","finishedAt":"…","durationMs":512000,"status":"ok",
 "mode":"live","batch":"2026-12-01_0800","dir":"data/2026-12-01/0800",
 "stages":[{"name":"collect","status":"ok","durationMs":42000,"detail":{"newArticles":30}},
           {"name":"rewrite","status":"ok","durationMs":430000,"detail":{"rewritten":30,"raw":30},"exitCode":0},
           {"name":"quality","status":"warn","detail":{"pass":28,"fail":2,"missing":0,"pruned":2}},
           {"name":"build","status":"ok","detail":{"batches":3,"articles":95}}],
 "counts":{"raw":30,"rewritten":30},"publishUrl":"https://….vercel.app","errors":[]}
```

`status`: `ok` · `no-new` · `stalled` · `failed` · `auth-error` · `quota-exceeded` · `publish-failed`.

### 스케줄러 등록 (하루 2회 · 평일 08:00·14:00)

**macOS / Linux — cron**

```cron
# crontab -e
0 8,14 * * 1-5 cd /path/to/fastview-content1-news && /usr/local/bin/node auto-cycle.mjs --publish >> data/auto-cycle.log 2>&1
```

- `node` 는 `which node` 로 확인한 **절대 경로**를 쓴다(cron 의 PATH 는 최소).
- Vercel 무인 배포는 `VERCEL_TOKEN` 을 환경변수로 넘기거나 `vercel login` 세션을 유지한다.
- macOS 에서 cron 이 안 돌면 **시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근** 에 `cron` 을 추가한다.
- 대구지사(`fastview-ai-news`) 스케줄과 **시간을 겹치지 않게** 잡는다(같은 PC·같은 네이버 계정으로 동시에 긁지 않는다).

**Windows — 작업 스케줄러** (같은 일을 `auto-cycle.cmd` 로도 할 수 있다)

```bat
schtasks /Create /TN "fastview-content1-news 09:00" /SC WEEKLY /D MON,TUE,WED,THU,FRI /ST 09:00 ^
  /TR "\"C:\Program Files\nodejs\node.exe\" C:\fastview-content1-news\auto-cycle.mjs --publish"
schtasks /Create /TN "fastview-content1-news 15:00" /SC WEEKLY /D MON,TUE,WED,THU,FRI /ST 15:00 ^
  /TR "\"C:\Program Files\nodejs\node.exe\" C:\fastview-content1-news\auto-cycle.mjs --publish"
```

- 작업 속성: **가장 높은 권한으로 실행**, **AC 전원일 때만** 해제, **작업이 이미 실행 중이면 새 인스턴스 시작 안 함** 권장(락이 한 번 더 막아 준다).
- 절전·종료로 놓친 슬롯은 “시작 시 놓친 작업 실행” 으로 따라잡는다. 이미 받은 기사는 건너뛰므로 중복 비용이 없다.

### 운영 팁

- 멈춘 사이클 이어서: `node auto-cycle.mjs --use-batch data/<날짜>/<HHMM>` (수집을 건너뛰고 빠진 랭크만)
- 게이트·빌드만 다시: `node auto-cycle.mjs --use-batch <배치> --skip-rewrite`
- 빌드된 것만 배포: `node lib/build-site.mjs && node publish.mjs --no-build`
- 오늘 슬롯이 나갔는지: `tail -n 5 data/auto-cycle-history.jsonl`
- 실패 알림(데스크톱)은 `lib/notify.mjs` 가 OS 기본 도구로 띄운다(없으면 터미널 벨).
- 수집이 갑자기 0건이면: `node collect.mjs --limit 3` 로 랭킹 화면 구조가 바뀌었는지 먼저 확인한다(`랭킹 화면에서 기사 목록을 찾지 못했습니다` 가 나오면 파서 수정).

## 데이터 형식

- `raw.json` — `{date, time, source:"naver-news-ranking", ranking:{url, date, presses:[{id,name}]}, count, items:[…]}`
  - `items[]` = `{rank, id, url, title, source, pressId, pressName, pressRank, blocks}`
  - `id` = `<oid>/<aid>` (중복 판정에 쓴다), `pressRank` = 그 언론사 안에서의 순위
  - `blocks` = `[{type:"text", text}]` / `[{type:"image", src, caption}]` — 캡션의 크레딧(`사진=…`, `ⓒ연합뉴스`) 포함
- `rewritten.json` / `rewritten.part-<시작>-<끝>.json` — `{date, time, items:[{rank, title, titleAlt[2], blocks}]}`, 추가한 문장은 `{type:"text", added:true, text}`
- `rewrite-last-run.json` — 마지막 실행의 `pending`/`generated`/`failed`/`merge`
- `rewrite-queue.json` — 게이트 불합격으로 재작성 대기 중인 랭크
- `site/data.js` — `window.ARCHIVE = {generatedAt, batches:[{id, date, time, source, count, doneCount, items:[{rank, url, press, pressRank, original, rewritten}]}]}`

배치 id는 `<날짜>_<폴더명>`(예: `2026-12-01_0030`). **한 번 정해진 id는 바꾸지 않는다** — 복사 기록이 id로 묶인다.

## 수집 방식 (브라우저 없음)

랭킹 화면은 SPA 가 아니라 **서버가 그려 준 HTML** 이다. 그래서 화면을 그대로 받아 파싱한다.

- 랭킹: `GET https://m.news.naver.com/rankingList[?date=YYYYMMDD]`
  → `<div class="rankingnews_box">`(언론사) 안의 `<em class="list_ranking_num">`(순위) + `<strong class="list_title">`(제목) + `n.news.naver.com/article/<oid>/<aid>` 링크
- 언론사 랭킹: `GET https://media.naver.com/press/<id>/ranking?type=popular[&date=YYYYMMDD]` — 20건, 같은 마크업
- 본문: `GET https://n.news.naver.com/article/<oid>/<aid>`

본문에서 쓰는 구조(2026-12 확인)

| 위치 | 처리 |
|---|---|
| `<article id="dic_area">` ⊂ `<div id="newsct_article">` (구형 `#articeBody`) | 본문 컨테이너 — 태그 균형으로 잘라 낸다 |
| `<strong class="media_end_summary">` | 네이버 요약 모듈 → **버린다** |
| `<span class="end_photo_org"> <img data-src="…"> <em class="img_desc">캡션</em>` | **남긴다**(지연 로딩이라 `data-src` 를 읽는다). 캡션 없으면 `img alt` |
| `<div class="navernews_end_title">소제목</div>` | 한 문단으로 남긴다 |
| `<div class="artical-btm">` · `ad_box` · `vod_player_wrap` · `nbd_btnz` | 광고·제보·구독·플레이어 껍데기 → **버린다** |
| 본문 밖 `<div class="copyright">` | 컨테이너 밖이라 애초에 들어오지 않는다 |

본문에서 버리는 것: 기자 바이라인(`[서울신문]`, `(KBS 안승길 기자)`, `[김규림 기자 imkyurim@…]`, 문단 끝 "홍길동 기자", 이메일),
`(영상취재 : …)`·`[영상취재 홍길동 …]` 같은 제작 크레딧, 방송 원고 표시(`<앵커>` `[기자]` `【 앵커 】`), 제보·구독 안내,
저작권 표시(`Copyright ⓒ …`, `무단 전재·재배포·AI 학습 금지`).
남기는 것: 사진 캡션과 크레딧(`사진=…`, `ⓒ연합뉴스`, `[연합뉴스 자료사진]`, `그래픽=…`), 본문 안의 인용 출처 문장.

## 파일

```
collect.mjs                     수집 — 네이버 뉴스 많이 본 랭킹 → data/<날짜>/<HHMM>/raw.json (중복 스킵·예절 지연)
lib/ranking-list.mjs            랭킹 HTML 파서 — 언론사 박스·언론사별 랭킹·라운드로빈 병합
lib/extract-article.mjs         기사 HTML → 제목·언론사 + 블록 배열 {type:text|image}
lib/collect-dedupe.mjs          기사 id 추출·중복 판정·배치 폴더 충돌 방지
lib/rewrite-batch.mjs           청크 분할·병렬 실행·이어쓰기·병합
lib/rewrite-prompt.mjs          프롬프트 조립(RULES 전문 + 자기 점검 지시)·출력 파싱·사진 병합
lib/rewrite-quality.mjs         품질 게이트 (유사도·분량·자리표시자·문단·문체·인용)
lib/text-metrics.mjs            인용문/크레딧 제거·2-gram Jaccard·문단 대응
lib/ai-client.mjs               Anthropic/OpenAI 호출 (재시도·인증오류 구분)
lib/mock-rewrite.mjs            --mock 용 가짜 리라이터
lib/build-site.mjs              data/** → site/data.js (buildSite() 를 publish·auto-cycle 이 함께 쓴다)
lib/notify.mjs                  실패·중단 데스크톱 알림 (macOS osascript · Linux notify-send · Windows 풍선)
publish.mjs                     빌드 → Vercel 배포 → data/last-publish.json (--dry-run · --build-only)
publish.cmd / auto-cycle.cmd    Windows 실행 래퍼(작업 스케줄러용)
auto-cycle.mjs                  한 사이클(수집→리라이트→게이트→빌드→배포) · 락 · 무진행 감시 · 이력
test/selftest.mjs               2·3단계 회귀 시험 20개
test/site-four.test.mjs         4단계 사이트 시험 29개
test/cycle-five-six.test.mjs    5·6단계 시험 15개 (헤더·배포·락·스톨·파이프라인)
test/fixtures/sample-2235/      품질 게이트 기준 샘플(raw.json + rewritten.json) — 시험이 읽는 고정 자료
test/fixtures/sample-2243/      배치 E2E 용 30건 raw.json
serve.mjs                       로컬 미리보기 서버
rewrite/RULES.md                리라이트 규칙(프롬프트 원문) — 종합 뉴스 스트레이트판
site/index.html                 단일 파일 프런트엔드 — 로그인 게이트 · 3단 비교 · 복사 배지 · 월별 통계
site/config.js                  Supabase url/anonKey (비어 있으면 로컬 미리보기 모드)
site/config.example.js          설정 예시
site/vercel.json                noindex·nofollow 전체 + data.js/config.js no-store
site/robots.txt                 크롤링 차단
supabase/schema.sql             copies · copy_events 테이블 + RLS + Realtime publication
site/data.js                    빌드 산출물 — 사이트가 읽는 유일한 데이터 (git 제외)
data/<날짜>/<HHMM>/             raw.json, rewritten.json, rewritten.part-*.json, auto-cycle-history.jsonl
```

## 시험 자료와 `data/` 정리 규칙

- 시험은 **`test/fixtures/`** 만 읽는다. `data/` 는 실제 수집분만 둔다(시험을 돌려도 `data/` 가 더러워지지 않는다).
- `test/*.test.mjs` 는 중간 산출물을 `test/tmp/` 에만 만들고 끝나면 지운다.
- `--mock` 으로 만든 `rewritten.json` 은 **게이트에서 전부 불합격**하므로, 실제 배치에 남기지 말고 지운다.
  (`node lib/rewrite-batch.mjs --dir <배치> --mock` 을 시험했다면 `<배치>/rewritten*`·`rewrite-last-run.json` 을 지운다)

## 아직 없는 것 (스펙 중 남은 것)

- `collect-나머지.mjs`(수집 B) — 지금은 네이버 뉴스 많이 본 랭킹 단일 소스. 다른 소스(섹션별 랭킹·댓글 많은 랭킹)는 아직 없다.
- 랭킹 화면이 보여 주는 언론사 5곳은 요청마다 달라진다 — 같은 시간대에 두 번 돌리면 다른 30건이 나올 수 있다(중복 id 만 걸러 낸다).
- 완주 워치독 — 사이클 **밖에서** “오늘 슬롯이 배포까지 갔는지” 판정해 되살리는 프로세스. 지금은 `auto-cycle-history.jsonl` 로 수동 확인한다.
- 과부하(429/503/529) 전용 재시도 대기(12분) — `rewrite-batch` 내부 지수 백오프가 1차로 막고, 사이클 단위 재시도는 없다.
- 묵은 배치 포기(수집 후 5시간 초과) — 자동으로 큐에서 빼지 않는다.
- 수집 직후 수집분만 먼저 push — `data/` 를 저장소에 올리지 않기로 해서(저작권) 해당 없음. 대신 로컬 `data/` 에 남아 `--use-batch` 로 이어받는다.
- 사이트에서 재리라이트(규칙 문서를 함수 폴더로 자동 복사) — 아직 없다.

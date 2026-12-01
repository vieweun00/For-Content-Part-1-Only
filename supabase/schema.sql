-- =============================================================================
--  콘텐츠1파트 · 네이버 뉴스 랭킹 AI 리라이트 · 4단계 Supabase 스키마
--
--  실행: Supabase 대시보드 → SQL Editor → 이 파일 전체 붙여넣기 → Run
--  여러 번 실행해도 안전하도록 만들었다(이미 있으면 넘어간다).
--
--  테이블 두 벌
--   · public.copies      — 지금 "누가 복사해 갔는가"(현재 상태). 취소하면 그 행을 지운다.
--   · public.copy_events — 복사/취소를 누른 사실을 지우지 않고 쌓는 이력(append-only).
--  통계는 반드시 copy_events 로 낸다. 현재 상태만 보면 취소분이 통계에서 사라진다.
--
--  RLS: 로그인한 사용자는 전부 읽기, 쓰기는 자기 것만.
-- =============================================================================

-- gen_random_uuid() — PostgreSQL 13+ 에는 내장. 확장이 없으면 만들어 둔다.
create extension if not exists pgcrypto;

-- ── 현재 복사 상태 ────────────────────────────────────────────────────────────
create table if not exists public.copies (
  id            uuid primary key default gen_random_uuid(),
  batch_id      text        not null,          -- <날짜>_<폴더명>  (한 번 정해지면 안 바뀐다)
  rank          int         not null,          -- 배치 안 기사 순위
  article_url   text,
  article_title text,
  user_id       uuid        references auth.users (id) on delete cascade,
  user_email    text,
  user_name     text,
  copied_at     timestamptz not null default now()
);

create index if not exists copies_batch_rank_idx on public.copies (batch_id, rank);
create index if not exists copies_copied_at_idx  on public.copies (copied_at desc);

-- 같은 사람이 같은 기사를 두 번 "복사 표시"하지 못하게 한다(취소 후 다시 복사는 행이 지워져 가능).
create unique index if not exists copies_batch_rank_user_key
  on public.copies (batch_id, rank, user_id);

-- ── 복사/취소 이력 (통계의 원천) ─────────────────────────────────────────────
create table if not exists public.copy_events (
  id            uuid primary key default gen_random_uuid(),
  batch_id      text        not null,
  rank          int         not null,
  article_url   text,
  article_title text,
  user_id       uuid        references auth.users (id) on delete set null,
  user_email    text,
  user_name     text,
  event         text        not null check (event in ('copy', 'cancel')),
  copied_at     timestamptz not null default now()
);

create index if not exists copy_events_copied_at_idx  on public.copy_events (copied_at desc);
create index if not exists copy_events_batch_rank_idx on public.copy_events (batch_id, rank);

-- ── RLS ────────────────────────────────────────────────────────────────────
alter table public.copies      enable row level security;
alter table public.copy_events enable row level security;

-- copies: 로그인 사용자 전체 읽기 / 내 기록만 추가 / 내 기록만 삭제
drop policy if exists "copies: 로그인 사용자 읽기" on public.copies;
create policy "copies: 로그인 사용자 읽기"
  on public.copies for select to authenticated
  using (true);

drop policy if exists "copies: 내 기록만 추가" on public.copies;
create policy "copies: 내 기록만 추가"
  on public.copies for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists "copies: 내 기록만 삭제" on public.copies;
create policy "copies: 내 기록만 삭제"
  on public.copies for delete to authenticated
  using (user_id = auth.uid());

-- copy_events: 로그인 사용자 전체 읽기 / 내 이벤트만 추가 / 수정·삭제 정책 없음(이력은 못 지운다)
drop policy if exists "copy_events: 로그인 사용자 읽기" on public.copy_events;
create policy "copy_events: 로그인 사용자 읽기"
  on public.copy_events for select to authenticated
  using (true);

drop policy if exists "copy_events: 내 이벤트만 추가" on public.copy_events;
create policy "copy_events: 내 이벤트만 추가"
  on public.copy_events for insert to authenticated
  with check (user_id = auth.uid());

-- ── Realtime ───────────────────────────────────────────────────────────────
-- 다른 팀원이 복사하면 새로고침 없이 배지가 붙어야 한다(postgres_changes).
-- 이미 publication 에 들어 있으면 오류(42710)이므로 무시한다.
do $$
begin
  alter publication supabase_realtime add table public.copies;
exception
  when duplicate_object then null;                     -- 이미 추가됨
  when undefined_object then null;                     -- publication 이 없는 프로젝트
end
$$;

do $$
begin
  alter publication supabase_realtime add table public.copy_events;
exception
  when duplicate_object then null;
  when undefined_object then null;
end
$$;

-- DELETE 이벤트에서도 이전 행을 온전히 받고 싶으면(권장, 선택):
--   alter table public.copies replica identity full;
-- 기본(replica identity default)에서도 PRIMARY KEY(id)는 old 레코드에 실려 오므로
-- 사이트는 id 로 배지를 지운다. 굳이 켜지 않아도 된다.

-- ── 확인용 ─────────────────────────────────────────────────────────────────
-- select * from public.copies      order by copied_at desc limit 20;
-- select * from public.copy_events order by copied_at desc limit 20;

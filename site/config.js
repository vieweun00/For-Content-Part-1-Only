// 사이트 설정 — 이 파일 하나만 고치면 된다.
//
//  · Supabase 를 붙이지 않으면(값이 비어 있으면) 사이트는 **로컬 미리보기 모드**로 뜬다.
//    localStorage 에 복사 기록을 남기고, 팀원 전환 드롭다운으로 여러 사람을 흉내 낼 수 있다.
//    UI·복사·필터·통계를 키 없이 전부 확인할 수 있다.
//
//  · 실제 팀 운영: Supabase 프로젝트 → Settings → API 에서 두 값을 복사해 채운다.
//      supabaseUrl     예) https://abcdefghijklmnop.supabase.co
//      supabaseAnonKey 예) eyJhbGciOiJIUzI1NiIs...  (anon/public 키 — 공개되어도 되는 키)
//    ⚠ service_role 키는 절대 넣지 않는다. 이 파일은 사이트에 그대로 배포된다.
//
//  · 계정은 회원가입 없이 관리자가 Supabase → Authentication → Users 에서 만든다.
//    (Add user → 이메일·비밀번호 입력 → Auto Confirm User 체크)

window.APP_CONFIG = {
  supabaseUrl: "",
  supabaseAnonKey: "",
};

// 콘텐츠1파트 · 네이버 뉴스 랭킹 AI 리라이트 — 사이트 설정 예시
// 복사해서 site/config.js 로 저장한 뒤 값을 채운다.
//
//   cp site/config.example.js site/config.js
//
//  · 값이 비어 있으면 사이트는 **로컬 미리보기 모드**(localStorage 복사 기록 + 데모 팀원 전환)로
//    바로 뜬다. Supabase 키 없이도 모든 UI·복사·필터·통계를 체험할 수 있다.
//  · 값이 있으면 이메일/비밀번호 로그인 게이트가 뜨고, 복사 기록·월별 통계가 Supabase 로 간다.
//  · anon(public) 키만 쓴다. service_role 키는 절대 넣지 않는다 — 이 파일은 배포된다.

window.APP_CONFIG = {
  supabaseUrl: "",     // 예: "https://abcdefghijklmnop.supabase.co"
  supabaseAnonKey: "", // 예: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
};

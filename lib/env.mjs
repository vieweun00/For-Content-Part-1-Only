// .env 로더 — 의존성 없이 저장소 루트의 `.env` 를 process.env 에 채운다.
//
//   GEMINI_API_KEY=AIza...
//   OPENAI_API_KEY="sk-..."      # 따옴표·뒤 주석 허용
//   export REWRITE_MODEL=gemini-2.5-flash
//
// 이미 있는 환경변수는 덮어쓰지 않는다(셸·스케줄러·작업 스케줄러 설정이 우선).
// 파일이 없으면 조용히 넘어간다. .env 는 .gitignore 에 있어 커밋되지 않는다.
import fs from 'node:fs';

/**
 * @param {string} [file] 읽을 파일 (기본: 현재 작업 폴더의 .env)
 * @returns {boolean} 파일을 읽었으면 true
 */
export function loadEnvFile(file = '.env') {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const name = m[1];
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim(); // 값 뒤 주석
    }
    value = value.replace(/\\n/g, '\n');
    if (process.env[name] === undefined) process.env[name] = value;
  }
  return true;
}

export default loadEnvFile;

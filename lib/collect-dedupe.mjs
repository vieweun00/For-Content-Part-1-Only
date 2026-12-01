// 수집 중복 판정 — 같은 날짜 폴더에서 이미 받은 기사(고유 id <oid>/<aid>)를 모아 건너뛴다.
//
// 기사 id 는 네이버 뉴스 기사 URL 의 /article/<oid>/<aid> 에서 나온다.
//   https://n.news.naver.com/article/081/0003704643
//   https://m.news.naver.com/article/081/0003704643
// raw.json 에 id 필드가 없으면 URL 에서 복원한다(하위 호환).

import fs from 'node:fs/promises';
import path from 'node:path';

/** 'https://n.news.naver.com/article/081/0003704643' → '081/0003704643' */
export function articleIdFromUrl(url) {
  const m = String(url ?? '').match(/\/article\/(\d+)\/(\d+)/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** 항목의 고유 id — id 필드가 있으면 그대로, 없으면 URL 에서 복원 */
export function itemId(item) {
  const id = String(item?.id ?? '').trim();
  if (/^\d+\/\d+$/.test(id)) return id;
  return articleIdFromUrl(item?.url);
}

/**
 * 배치 폴더 이름 충돌 방지 — 같은 분에 두 번 돌아도 기존 raw.json 을 덮어쓰지 않는다.
 * (배치 id 가 <날짜>_<폴더> 이고 한 번 쓴 id 는 바뀌면 안 된다)
 * @returns {Promise<{dir:string,name:string}>} 쓸 수 있는 폴더 (<HHMM> 또는 <HHMM>-2, -3 …)
 */
export async function uniqueBatchDir(dateDir, hhmm) {
  const exists = async (file) => {
    try {
      await fs.access(file);
      return true;
    } catch {
      return false;
    }
  };
  let name = hhmm;
  for (let n = 2; await exists(path.join(dateDir, name, 'raw.json')); n++) name = `${hhmm}-${n}`;
  return { dir: path.join(dateDir, name), name };
}

async function readJsonSafe(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    console.warn(`  ! 기존 raw.json 을 읽지 못했습니다 (${file}): ${err.message}`);
    return null;
  }
}

/**
 * 같은 날짜 폴더(data/<YYYY-MM-DD>/*\/raw.json)에서 이미 수집한 기사 id 를 모은다.
 * 이번 실행의 출력 폴더도 포함한다 — 같은 분에 다시 돌려도 이미 받은 기사는 건너뛴다.
 * @param {string} dateDir  data/<YYYY-MM-DD> 절대경로
 * @returns {Promise<Set<string>>}
 */
export async function loadExistingIds(dateDir) {
  const ids = new Set();
  let entries;
  try {
    entries = await fs.readdir(dateDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return ids;
    throw err;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(dateDir, e.name);
    const raw = await readJsonSafe(path.join(dir, 'raw.json'));
    for (const it of raw?.items ?? []) {
      const id = itemId(it);
      if (id) ids.add(id);
    }
  }
  return ids;
}

/**
 * 목록 항목 배열에서 새 기사만 고른다.
 * @param {Array<{oid:string|number,aid:string|number}>} news
 * @param {Set<string>} existingIds
 * @returns {{fresh:Array, skipped:Array<{id:string, title?:string}>}}
 */
export function splitNewArticles(news, existingIds) {
  const fresh = [];
  const skipped = [];
  const seen = new Set();
  for (const n of news ?? []) {
    const id = `${n.oid}/${n.aid}`;
    if (existingIds.has(id) || seen.has(id)) skipped.push({ id, title: n.title });
    else {
      seen.add(id);
      fresh.push(n);
    }
  }
  return { fresh, skipped };
}

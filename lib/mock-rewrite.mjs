// --mock 용 가짜 리라이터. API 키 없이 청크 분할·병렬 실행·part 기록·이어쓰기·병합을 점검한다.
//
// ⚠ 내용은 원문을 그대로 쓰므로 품질 게이트(유사도)는 당연히 불합격한다.
//    파이프라인 시험에는 `--mock --no-quality` 를 함께 쓴다.
//    (게이트 자체 시험은 실제 샘플 test/fixtures/sample-2235 와 test/selftest.mjs 가 맡는다.)

/** 결정적(같은 입력 → 같은 출력) 가짜 리라이트 */
export function mockRewrite(item, { images = false } = {}) {
  const texts = (item.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text);
  const rotated = texts.length > 1 ? [...texts.slice(1), texts[0]] : [...texts];

  // 문단 재편 흉내: 앞의 두 문단을 하나로 합친다
  const blocks = [];
  if (rotated.length >= 2) {
    blocks.push({ type: 'text', text: `${rotated[0]} ${rotated[1]}` });
    for (const t of rotated.slice(2)) blocks.push({ type: 'text', text: t });
  } else {
    for (const t of rotated) blocks.push({ type: 'text', text: t });
  }
  blocks.push({ type: 'text', added: true, text: '이 기사는 파이프라인 시험용 가짜 리라이트입니다.' });

  if (images) {
    const imgs = (item.blocks ?? []).filter((b) => b.type === 'image' && b.src);
    // 첫 문단 뒤에 원문 사진을 그대로 붙인다
    blocks.splice(1, 0, ...imgs.map((b) => ({ type: 'image', src: b.src, caption: b.caption ?? '' })));
  }

  return {
    rank: item.rank,
    title: `${item.title} (모의)`,
    titleAlt: [`${item.title} (모의 대안 1)`, `${item.title} (모의 대안 2)`],
    blocks,
  };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewItem } from './review.ts';
import type { Ask } from './llm.ts';
import type { NewsItem } from './types.ts';

const source = '삼성전자는 27일 새 사진 편집 기능을 시험하고 있다고 밝혔다.  이 기능은 내년에 나올 예정이다. 가격은 정해지지 않았다.';
const item: NewsItem = {
  title: '삼성, 새 사진 편집 기능 시험', date: '2026-11-30', sourceName: '출처', sourceUrl: 'https://a.example/1', lang: 'ko', roles: ['일반 사무'],
  summary: ['삼성전자가 새 사진 편집 기능을 시험하고 있습니다.', '이 기능은 내년에 나올 예정입니다.', '가격은 아직 정해지지 않았습니다.'],
  whyItMatters: '사진 편집이 쉬워질 수 있습니다.',
};
const ok = (line: number, quote: string) => ({ line, claim: '주장', quote, verdict: 'supported', note: '' });
const good = [
  ok(0, '새 사진 편집 기능을 시험하고 있다고 밝혔다'),
  ok(1, '삼성전자는 27일 새 사진 편집 기능을 시험하고 있다고 밝혔다.'),
  ok(2, '이 기능은 내년에 나올 예정이다.'),
  ok(3, '가격은 정해지지 않았다.'),
];
const answer = (claims: object[], whyItMattersOk = true): Ask => async () => ({ claims, whyItMattersOk });

test('모든 줄에 원문 그대로의 근거가 있으면 통과한다', async () => {
  assert.deepEqual(await reviewItem(item, source, answer(good)), []);
});

test('인용의 띄어쓰기 차이는 봐준다', async () => {
  const claims = [...good.slice(0, 3), ok(3, '가격은   정해지지\n않았다.')];
  assert.deepEqual(await reviewItem(item, source, answer(claims)), []);
});

test('원문에 없는 인용을 근거로 대면 싣지 않는다', async () => {
  const claims = [...good.slice(0, 3), ok(3, '가격은 100만 원으로 정해졌다.')];
  assert.match((await reviewItem(item, source, answer(claims))).join(), /인용이 원문에 없음/);
});

test('근거가 없거나 왜곡됐다고 판정된 주장이 하나라도 있으면 싣지 않는다', async () => {
  for (const verdict of ['unsupported', 'distorted']) {
    const claims = [...good, { line: 2, claim: '확정됐다', quote: '', verdict, note: '원문은 예정이라고만 함' }];
    assert.match((await reviewItem(item, source, answer(claims))).join(), /원문은 예정이라고만 함/);
  }
});

test('검토에서 빠진 줄이 있으면 싣지 않는다', async () => {
  assert.match((await reviewItem(item, source, answer(good.slice(0, 3)))).join(), /3번 줄.*검토되지 않음/);
});

test('whyItMatters가 원문에 없는 사실을 말하면 싣지 않는다', async () => {
  assert.match((await reviewItem(item, source, answer(good, false))).join(), /의미/);
});

test('형식이 틀린 답은 통과시키지 않는다', async () => {
  assert.ok((await reviewItem(item, source, async () => ({}))).length > 0);
  assert.ok((await reviewItem(item, source, async () => null)).length > 0);
});

test('검토자에게 원문과 제목·요약 줄을 번호와 함께 보낸다', async () => {
  let seen = '';
  await reviewItem(item, source, async (_s, user) => { seen = user; return { claims: good, whyItMattersOk: true }; });
  assert.ok(seen.includes(source));
  assert.ok(seen.includes('[0] 삼성, 새 사진 편집 기능 시험'));
  assert.ok(seen.includes('[3] 가격은 아직 정해지지 않았습니다.'));
});

import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchFeeds, type Source } from './lib/rss.ts';
import { fetchArticleText } from './lib/article.ts';
import { filterNew } from './lib/dedupe.ts';
import { makeAsk, selectCandidates, summarize, type Ask } from './lib/llm.ts';
import { makeClaudeAsk } from './lib/claude.ts';
import { reviewItem } from './lib/review.ts';
import { newsFileName, readBlockedUrls, readRecentTitles, readExistingUrls, toMarkdown } from './lib/newsFile.ts';

/** 한국 시간 기준 YYYY-MM-DD. */
export const seoulDate = (d: Date): string =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(d);

type Deps = {
  sources: Source[];
  newsDir: string;
  /** 내린 글 주소 목록 파일. readBlockedUrls 참고 */
  blockedFile?: string;
  /** YYYY-MM-DD, 게시 날짜 */
  today: string;
  ask: Ask;
  /** 요약을 원문과 대조할 검토자. 주면 통과한 글만 싣는다. */
  review?: Ask;
  fetchFn?: typeof fetch;
  now?: Date;
  dryRun?: boolean;
};

/** 수집 → 중복 제거 → 선별 → 본문 받기 → 요약 → 검토 → 저장. 한 글의 실패는 그 글만 건너뛴다. */
export async function runCollect(deps: Deps): Promise<{ written: string[] }> {
  const { sources, newsDir, blockedFile, today, ask, review, fetchFn, now, dryRun = false } = deps;
  const candidates = await fetchFeeds(sources, { now, fetchFn });
  const known = new Set([...(await readExistingUrls(newsDir)), ...(blockedFile ? await readBlockedUrls(blockedFile) : [])]);
  const fresh = filterNew(candidates, known);
  const picked = await selectCandidates(fresh, ask, { published: await readRecentTitles(newsDir, today) });
  console.log(`[collect] 후보 ${candidates.length}건, 새 글 ${fresh.length}건, 선별 ${picked.length}건`);

  const written: string[] = [];
  let rejected = 0;
  for (const cand of picked) {
    try {
      const body = await fetchArticleText(cand.url, { fetchFn });
      let item = await summarize(cand, body, ask, today);
      if (!item) {
        console.log(`[collect] 건너뜀: ${cand.title}`);
        continue;
      }
      // 사람이 읽어 보지 않고 바로 공개되므로, 원문과 어긋나는 글은 여기서 떨어뜨린다.
      const source = `${cand.title}\n${body ?? cand.excerpt}`;
      let reasons = review ? await reviewItem(item, source, review) : [];
      if (review && reasons.length) {
        // 떨어진 글은 사유대로 한 번만 고쳐 쓰고 처음부터 다시 검토한다. 기준은 그대로다.
        console.log(`[review] 다시 씀: ${item.title}\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
        const fixed = await summarize(cand, body, ask, today, { item, reasons });
        if (fixed) {
          item = fixed;
          reasons = await reviewItem(item, source, review);
        }
      }
      if (reasons.length) {
        rejected++;
        console.log(`[review] 싣지 않음: ${item.title}\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
        if (blockedFile && !dryRun) await appendFile(blockedFile, `${item.sourceUrl}\n`);
        continue;
      }
      const name = newsFileName(item);
      const md = toMarkdown(item);
      if (dryRun) {
        console.log(`\n--- ${name} (저장 안 함)\n${md}`);
      } else {
        await mkdir(newsDir, { recursive: true });
        await writeFile(join(newsDir, name), md);
        // 나중에 내린 글이 다음 날 다시 올라오지 않게, 저장한 글의 원문 주소를 적어 둔다.
        // ponytail: 하루 10줄씩 늘어난다(1년 약 3,600줄). 느려지면 오래된 줄을 잘라 내기
        if (blockedFile) await appendFile(blockedFile, `${item.sourceUrl}\n`);
      }
      written.push(name);
    } catch (e) {
      console.warn(`[collect] 실패 (${cand.url}): ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`[collect] ${dryRun ? '시험 실행' : '저장'} ${written.length}건, 검토에서 떨어짐 ${rejected}건`);
  // 한두 건이 걸러지는 것은 정상이지만, 여러 건을 골라 놓고 전부 실패하면 모델이나 키가 고장 난 것이다.
  // 검토에서 떨어진 것은 실패가 아니라 제대로 걸러진 것이다.
  if (picked.length >= 3 && written.length + rejected === 0) {
    throw new Error(`${picked.length}건을 골랐지만 하나도 싣지 못했습니다`);
  }
  return { written };
}

async function main() {
  // ANTHROPIC_API_KEY가 있으면 Claude를, 없으면 OpenRouter(무료 모델)를 쓴다.
  let ask: Ask;
  let review: Ask;
  if (process.env.ANTHROPIC_API_KEY) {
    const used = { input: 0, output: 0, calls: 0 };
    ask = makeClaudeAsk({
      model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
      onUsage: (i, o) => { used.input += i; used.output += o; used.calls++; },
    });
    process.on('exit', () => console.log(`[llm] Claude 호출 ${used.calls}회, 입력 ${used.input} 토큰, 출력 ${used.output} 토큰`));
    // 검토는 요약을 쓴 모델보다 윗급 모델이 한다. 11/30 시험: 손으로 판정한 23건 중 Sonnet은 나쁜 글 9건을 모두, Haiku는 7~8건을 걸러냈다.
    const reviewed = { input: 0, output: 0, calls: 0 };
    review = makeClaudeAsk({
      model: process.env.REVIEW_MODEL || 'claude-sonnet-5-5',
      onUsage: (i, o) => { reviewed.input += i; reviewed.output += o; reviewed.calls++; },
    });
    process.on('exit', () => console.log(`[llm] 검토 호출 ${reviewed.calls}회, 입력 ${reviewed.input} 토큰, 출력 ${reviewed.output} 토큰`));
  } else if (process.env.OPENROUTER_API_KEY) {
    ask = makeAsk({ apiKey: process.env.OPENROUTER_API_KEY, model: process.env.LLM_MODEL || 'openrouter/free' });
    // ponytail: 무료 모델은 요약과 검토를 같은 모델이 한다. 검토 품질이 문제 되면 Claude 키를 쓴다.
    review = ask;
  } else {
    console.error('ANTHROPIC_API_KEY 또는 OPENROUTER_API_KEY 환경 변수가 필요합니다.');
    process.exit(1);
  }
  const root = new URL('..', import.meta.url);
  await runCollect({
    sources: JSON.parse(await readFile(new URL('sources.json', root), 'utf8')),
    newsDir: fileURLToPath(new URL('src/content/news', root)),
    blockedFile: fileURLToPath(new URL('blocked-urls.txt', root)),
    today: seoulDate(new Date()),
    ask,
    review,
    dryRun: process.argv.includes('--dry-run'),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

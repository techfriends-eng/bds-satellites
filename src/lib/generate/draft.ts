import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { leadTermsOf, normalizeArticle, splitAnswer } from "../article/html.ts";
import type { SiteConfig } from "../config/site.ts";
import { parseJson, Truncated, type Llm } from "../llm/client.ts";
import { render } from "../prompts/render.ts";
import { docsForPlan } from "../docs/search.ts";
import { createFetcher, docUrlAllowed, formatLog, type GetHtml } from "../research/fetcher.ts";
import {
  manualPath,
  mediumFeedUrl,
  MIN_SOURCE_WORDS,
  readSource,
  wordCount,
  youtubeId,
} from "../research/source.ts";
import { nowIso, type Db } from "../store/db.ts";
import type { Style } from "../style/rules.ts";
import { adoptedPost } from "../sources/adopt.ts";

/**
 * Черновик: разведка исходника → план с вердиктом → документация → статья и метаданные.
 * Каталог черновика <drafts>/<slug>/: <slug>.html, <slug>_meta.md (их читает линтер, имена по B0),
 * служебное — в .work/ (разведка, ответы, журналы прогона и проверок).
 */
export const DOC_LIMIT = 30_000;
// Статья целиком с кодом: рассуждение Sonnet 5.5 на effort medium съедало до 21k из 40k, и статья
// с большим примером обрывалась (python 1611). Потолок модели — 128k.
export const ARTICLE_MAX_TOKENS = 64_000;
// Час доклада — около 10 тыс. слов с кодом с экрана; у Gemini 2.5 рассуждение входит в тот же потолок.
export const VIDEO_MAX_TOKENS = 32_000;
// План — короткий JSON, но рассуждение входит в тот же потолок: qwen3.8-flash (A/B) съел 7723 из 8000,
// и ответ обрезался (python 1854, 01.12). Обрезанный ответ на запасную модель не уходит.
export const PLAN_MAX_TOKENS = 32_000;

export type Plan = {
  verdict: "take" | "skip";
  why: string;
  slug: string;
  key: string;
  title: string;
  doc_urls?: string[];
  [k: string]: unknown;
};

export type Candidate = {
  id: number;
  url: string;
  title: string;
  summary: string;
  body?: string;
  source_id: string;
  published: string | null;
};

export type DraftDeps = {
  db: Db;
  cfg: SiteConfig;
  llm: Llm;
  style: Style;
  promptDirs: string[];
  draftsDir: string;
  /** Тексты от автора: <manualDir>/<id кандидата>.md (RUNBOOK §5). */
  manualDir?: string;
  getHtml: GetHtml;
};

type Research = { source: string; docs: string; fetchLog: string; plan: Plan };

/** Разведка с планом до готового черновика: если write упал, следующий прогон не платит за план снова. */
export function researchCachePath(draftsDir: string, candidateId: number) {
  return join(draftsDir, ".plans", `${candidateId}.json`);
}

export function draftPaths(dir: string, slug: string) {
  return {
    dir,
    html: join(dir, `${slug}.html`),
    meta: join(dir, `${slug}_meta.md`),
    work: join(dir, ".work"),
    research: join(dir, ".work", "research.json"),
  };
}

/**
 * Текст исходника по видео YouTube: модель этапа video смотрит его по ссылке (ADR 0002 §4).
 * Ответ кладётся в <drafts>/.video/<id видео>.md: доработка темы и повтор после сбоя за видео не платят.
 * Обрезанный по потолку ответ оплачен и годится как начало видео — берём его.
 */
export function videoReader(
  deps: Pick<DraftDeps, "cfg" | "llm" | "promptDirs" | "draftsDir">,
  candidateId: number,
): (url: string) => Promise<string> {
  return async (url) => {
    const id = youtubeId(url);
    if (!id) throw new Error(`не видео YouTube: ${url}`);
    const path = join(deps.draftsDir, ".video", `${id}.md`);
    if (existsSync(path)) return readFileSync(path, "utf8");
    const p = render(deps.promptDirs, "video", deps.cfg, { url });
    let text: string;
    try {
      text = await deps.llm.ask(
        "video",
        p.system,
        [
          { type: "text", text: p.user },
          { type: "video_url", video_url: { url } },
        ],
        VIDEO_MAX_TOKENS,
        candidateId,
      );
    } catch (err) {
      if (!(err instanceof Truncated)) throw err;
      text = err.text;
    }
    if (wordCount(text) >= MIN_SOURCE_WORDS) {
      mkdirSync(join(deps.draftsDir, ".video"), { recursive: true });
      writeFileSync(path, text);
    }
    return text;
  };
}

/** Причина пропуска платной статьи Medium: текста нет ни в ленте, ни на странице, автор его не носит. */
export const MEDIUM_PAYWALL = "medium_paywall";

/**
 * Статус unreadable: что пробовали и куда автору положить текст. Журнал и повтор — в pipeline.ts.
 * Medium — сразу skip: в лентах у платной (member-only) статьи только первые 20–30 слов, страница
 * роботу закрыта, а носить тексты руками автор не будет (решение 2026-11-23). Вместо неё берётся
 * следующий кандидат.
 */
function markUnreadable(deps: DraftDeps, row: Candidate, words: number, tried: string): void {
  if (mediumFeedUrl(row.url)) {
    deps.db
      .prepare("UPDATE candidates SET status = 'skip', skip_reason = ? WHERE id = ?")
      .run(`${MEDIUM_PAYWALL}: ${words} слов; ${tried}`.slice(0, 500), row.id);
    return;
  }
  const where = deps.manualDir ? manualPath(deps.manualDir, row.id) : "ручной файл";
  deps.db
    .prepare("UPDATE candidates SET status = 'unreadable', skip_reason = ? WHERE id = ?")
    .run(`нужен текст от автора в ${where}; ${words} слов; ${tried}`.slice(0, 500), row.id);
}

/**
 * Заново читает исходник готового черновика в research.json. План и документация остаются.
 * Текста нет — файл не меняется. Если в черновике уже есть текст исходника от MIN_SOURCE_WORDS слов, правка
 * идёт по нему (решение автора 04.12, вариант б: исходник — повод, факты из документации; kafka 541 546 562,
 * spark 376 снимались, когда сайт вендора перестал отвечать). Иначе — ok: false и то, что пробовали.
 */
export async function refreshSource(
  deps: Pick<DraftDeps, "manualDir" | "getHtml"> & { video?: (url: string) => Promise<string> },
  row: Pick<Candidate, "id" | "url" | "summary" | "body">,
  dir: string,
  slug: string,
): Promise<{ words: number; tried: string; ok: boolean }> {
  const read = await readSource(row, deps);
  const tried = formatLog(read.log);
  const { research: path } = draftPaths(dir, slug);
  if (read.text === null) {
    const stored = existsSync(path)
      ? ((JSON.parse(readFileSync(path, "utf8")) as Research).source ?? "")
      : "";
    const words = wordCount(stored);
    if (words >= MIN_SOURCE_WORDS)
      return { words, tried: `${tried}\nвзят текст из черновика`, ok: true };
    return { words: read.words, tried, ok: false };
  }
  const research = JSON.parse(readFileSync(path, "utf8")) as Research;
  writeFileSync(path, JSON.stringify({ ...research, source: read.text, fetchLog: tried }));
  return { words: read.words, tried, ok: true };
}

/**
 * Slug придумывает модель и о занятых не знает. Каталог другой темы не отдаём: новая статья легла бы
 * поверх её файлов и с её gates.json ушла бы в её пост WP непроверенной.
 */
export function freeSlug(db: Db, slug: string | undefined, id: number): string {
  const rows = db.prepare("SELECT dir FROM drafts WHERE candidate_id != ?").all(id);
  const taken = new Set((rows as { dir: string }[]).map((d) => basename(d.dir)));
  const own = /^[a-z0-9_]+$/.test(slug ?? "") ? slug! : `sat_${id}`;
  // Запасное имя тоже могло достаться другой теме: kraft_14 бывает и slug от модели.
  let free = own;
  for (let n = 1; taken.has(free); n++) free = `${own}_${id}${n > 1 ? `_${n}` : ""}`;
  return free;
}

/**
 * Возвращает каталог черновика или null: план сказал «не брать» (status = rejected) либо текст исходника
 * получить не удалось (status = unreadable). LLM в последнем случае не вызывается.
 */
export async function writeDraft(deps: DraftDeps, row: Candidate): Promise<string | null> {
  const { db, cfg, llm, style, promptDirs } = deps;
  const meta = JSON.stringify({
    title: row.title,
    url: row.url,
    source: row.source_id,
    published: row.published,
  });
  const cachePath = researchCachePath(deps.draftsDir, row.id);
  let research: Research;
  // Кэш до v0.1.18 мог держать план по анонсу из ленты: такой план не годится.
  const cached = existsSync(cachePath)
    ? (JSON.parse(readFileSync(cachePath, "utf8")) as Research)
    : null;
  if (cached && wordCount(cached.source) >= MIN_SOURCE_WORDS) {
    research = cached;
  } else {
    const fetcher = createFetcher(cfg.select.maxFetches, deps.getHtml);
    const read = await readSource(row, { ...deps, video: videoReader(deps, row.id) });
    fetcher.log.push(...read.log);
    if (read.text === null) {
      markUnreadable(deps, row, read.words, formatLog(read.log).replace(/\n/g, " "));
      rmSync(cachePath, { force: true });
      return null;
    }
    const source = read.text;
    const p = render(promptDirs, "plan", cfg, {
      meta,
      source,
      content_rules: style.contentRules,
      sat_delta: style.satDelta,
    });
    const plan = parseJson<Plan>(await llm.ask("plan", p.system, p.user, PLAN_MAX_TOKENS, row.id));
    if (plan.verdict !== "take") {
      db.prepare("UPDATE candidates SET status = 'rejected', score_reason = ? WHERE id = ?").run(
        `план: ${plan.why ?? ""}`.slice(0, 500),
        row.id,
      );
      return null;
    }
    const docs: string[] = [];
    for (const url of (plan.doc_urls ?? []).slice(0, 3)) {
      if (!docUrlAllowed(cfg.docs, url)) {
        fetcher.log.push({ url, result: "адрес вне разделов документации из конфига" });
        continue;
      }
      const text = await fetcher.text(url, DOC_LIMIT);
      if (text) docs.push(`### ${url}\n${text}`);
    }
    // Индекс документации версий стенда (ADR 0002): дополняет страницы из doc_urls, не заменяет.
    const indexed = await docsForPlan(plan, cfg.docsIndex, (result) =>
      fetcher.log.push({ url: "docs-index", result }),
    );
    if (indexed) docs.push(indexed);
    research = { source, docs: docs.join("\n\n"), fetchLog: formatLog(fetcher.log), plan };
    mkdirSync(join(deps.draftsDir, ".plans"), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(research));
  }
  const { source, docs, plan } = research;
  const slug = freeSlug(db, plan.slug, row.id);

  const paths = draftPaths(join(deps.draftsDir, slug), slug);
  mkdirSync(paths.work, { recursive: true });
  writeFileSync(paths.research, JSON.stringify(research));

  const w = render(promptDirs, "write", cfg, {
    slug,
    plan: JSON.stringify(plan, null, 1),
    meta,
    source,
    docs: docs || "(нет)",
    style_guide: style.styleGuide,
    content_rules: style.contentRules,
    sat_delta: style.satDelta,
    sat_top: style.satTop,
  });
  let answer: string;
  try {
    answer = await llm.ask("write", w.system, w.user, ARTICLE_MAX_TOKENS, row.id);
  } catch (err) {
    // Обрезанный ответ оплачен: сохраняем для разбора, кандидат остаётся picked.
    if (err instanceof Truncated) writeFileSync(join(paths.work, "write.partial.txt"), err.text);
    throw err;
  }
  const { article, meta: metaMd } = splitAnswer(answer);
  // Каталог мог остаться от прежнего черновика (sat adopt): его прогон к новому коду не относится.
  rmSync(join(paths.work, "run.json"), { force: true });
  writeFileSync(paths.html, `${normalizeArticle(article, leadTermsOf(metaMd))}\n`);
  writeFileSync(paths.meta, `${metaMd}\n`);
  db.prepare("INSERT OR REPLACE INTO drafts (candidate_id, dir, created) VALUES (?, ?, ?)").run(
    row.id,
    paths.dir,
    nowIso(),
  );
  // Тема из sat adopt: черновик обновит старый пост вместо нового (ToDo 97).
  const adoptedId = adoptedPost(db, row.id);
  if (adoptedId)
    db.prepare("UPDATE drafts SET wp_post_id = ? WHERE candidate_id = ?").run(adoptedId, row.id);
  db.prepare("UPDATE candidates SET status = 'drafted' WHERE id = ?").run(row.id);
  rmSync(cachePath, { force: true });
  return paths.dir;
}

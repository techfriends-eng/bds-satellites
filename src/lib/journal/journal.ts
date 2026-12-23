import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SiteConfig } from "../config/site.ts";
import { stripForText } from "../gates/checks.ts";
import type { GatesReport } from "../gates/run.ts";
import { words } from "../dedup/keys.ts";
import { CANDIDATE_COLS, type Db } from "../store/db.ts";

/**
 * Журнал для BDS Хаба: статьи и прогоны в базе sat на auto08 (sat_writer, только с progon).
 * Хаб читает её через FDW на supan8n (RUNBOOK stack-radar §5). Недоступна база — предупреждение,
 * прогон не падает: журнал не причина терять статьи.
 */
export type Query = (sql: string, params: unknown[]) => Promise<unknown>;

/**
 * updated_at меняется только вместе со строкой. Раньше дату ставил каждый upsert, и пересинк журнала
 * (sync после деплоя, 05.12 и 17.12) переносил старые отказы в текущую неделю отчёта, а такт, который
 * трогал неизменную статью, не давал сработать сторожу `sat_stuck`.
 */
export const UPSERT = `
INSERT INTO sat.articles (site, candidate_id, title, source_url, source_id, status, words, gates_ok, gates,
                          review_high, review_medium, wp_post_id, wp_url, wp_status, cost_usd, updated_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now())
ON CONFLICT (site, candidate_id) DO UPDATE SET
  title = EXCLUDED.title, status = EXCLUDED.status, words = EXCLUDED.words, gates_ok = EXCLUDED.gates_ok,
  gates = EXCLUDED.gates, review_high = EXCLUDED.review_high, review_medium = EXCLUDED.review_medium,
  wp_post_id = COALESCE(EXCLUDED.wp_post_id, sat.articles.wp_post_id),
  wp_url = COALESCE(EXCLUDED.wp_url, sat.articles.wp_url),
  wp_status = COALESCE(EXCLUDED.wp_status, sat.articles.wp_status),
  cost_usd = EXCLUDED.cost_usd,
  updated_at = CASE WHEN (sat.articles.title, sat.articles.status, sat.articles.words, sat.articles.gates_ok,
                          sat.articles.gates, sat.articles.review_high, sat.articles.review_medium,
                          sat.articles.wp_post_id, sat.articles.wp_url, sat.articles.wp_status, sat.articles.cost_usd)
                    IS DISTINCT FROM
                         (EXCLUDED.title, EXCLUDED.status, EXCLUDED.words, EXCLUDED.gates_ok,
                          EXCLUDED.gates, EXCLUDED.review_high, EXCLUDED.review_medium,
                          COALESCE(EXCLUDED.wp_post_id, sat.articles.wp_post_id),
                          COALESCE(EXCLUDED.wp_url, sat.articles.wp_url),
                          COALESCE(EXCLUDED.wp_status, sat.articles.wp_status), EXCLUDED.cost_usd)
               THEN now() ELSE sat.articles.updated_at END`;

export function articleRow(db: Db, cfg: SiteConfig, candidateId: number): unknown[] {
  const c = db
    .prepare(`SELECT ${CANDIDATE_COLS} FROM candidates WHERE id = ?`)
    .get(candidateId) as Record<string, unknown>;
  const d = db.prepare("SELECT * FROM drafts WHERE candidate_id = ?").get(candidateId) as
    | Record<string, unknown>
    | undefined;
  const cost = (
    db
      .prepare("SELECT coalesce(sum(cost_usd), 0) AS c FROM llm_calls WHERE candidate_id = ?")
      .get(candidateId) as {
      c: number;
    }
  ).c;
  let title = String(c.title);
  let wordCount: number | null = null;
  let report: GatesReport | null = null;
  if (d) {
    const dir = String(d.dir);
    const slug = dir.split("/").pop()!;
    const html = join(dir, `${slug}.html`);
    const meta = join(dir, `${slug}_meta.md`);
    if (existsSync(meta))
      title =
        readFileSync(meta, "utf8")
          .match(/\*\*Заголовок статьи:\*\*\s*(.+)/)?.[1]
          .trim() ?? title;
    if (existsSync(html)) wordCount = words(stripForText(readFileSync(html, "utf8"))).length;
    const g = join(dir, ".work", "gates.json");
    if (existsSync(g)) report = JSON.parse(readFileSync(g, "utf8")) as GatesReport;
  }
  const sev = (s: string) => (report ? report.review.filter((i) => i.severity === s).length : null);
  return [
    cfg.siteId,
    candidateId,
    title,
    c.url,
    c.source_id,
    c.status,
    wordCount,
    report ? report.ok : null,
    report ? JSON.stringify(report.checks) : null,
    sev("high"),
    sev("medium"),
    d?.wp_post_id ?? null,
    d?.wp_url ?? null,
    d?.wp_status ?? null,
    Math.round(cost * 1000) / 1000,
  ];
}

/**
 * Строка учёта темы для недельного отчёта о браке (stack-radar, раздел «Спутники: брак и круги»):
 * сколько правок `revise` прошла тема и почему снята. Колонок под это в sat.articles нет, поэтому
 * учёт идёт в `sat.runs.stats.ledger`; отчёт берёт последнюю запись по теме.
 */
export function ledgerRow(
  db: Db,
  id: number,
): { id: number; revisions: number; reason: string | null } {
  const c = db.prepare("SELECT status, score_reason FROM candidates WHERE id = ?").get(id) as
    | { status: string; score_reason: string | null }
    | undefined;
  const { n } = db
    .prepare("SELECT count(*) AS n FROM llm_calls WHERE candidate_id = ? AND stage = 'revise'")
    .get(id) as { n: number };
  return { id, revisions: n, reason: c?.status === "rejected" ? (c.score_reason ?? null) : null };
}

/**
 * Упали все ленты сбора: такт отработал, но нового не увидел. Сторож `sat_last` читает только `sat.runs.error`, поэтому
 * причина идёт туда. Код выхода прежний: шаги после сбора прошли, второй тревоги (юнит) не нужно.
 */
export function feedsDown(stats: Record<string, unknown>): string | null {
  const { feeds, feed_errors, feed_error_codes } = stats;
  if (!feeds || feeds !== feed_errors) return null;
  return `сбор: упали все ленты (${feeds}), коды ${JSON.stringify(feed_error_codes ?? {})}`;
}

export function createJournal(db: Db, cfg: SiteConfig, command: string) {
  const started = new Date();
  const touched = new Set<number>();
  const stats: Record<string, unknown> = { command };
  return {
    stats,
    touch: (id: number) => touched.add(id),
    /** false — журнал настроен, но строка не записана (сеть, pg_hba): прогон должен выйти с кодом 1. */
    async close(
      query: Query | null,
      costUsd: number,
      error: string | null = null,
    ): Promise<boolean> {
      if (!query) return true;
      try {
        const ids = [...touched].sort((a, b) => a - b);
        for (const id of ids) await query(UPSERT, articleRow(db, cfg, id));
        if (ids.length) stats.ledger = ids.map((id) => ledgerRow(db, id));
        await query(
          "INSERT INTO sat.runs (site, started_at, finished_at, stats, cost_usd, error) VALUES ($1, $2, now(), $3, $4, $5)",
          [
            cfg.siteId,
            started.toISOString(),
            JSON.stringify(stats),
            Math.round(costUsd * 1000) / 1000,
            [feedsDown(stats), error].filter(Boolean).join("; ").slice(0, 500) || null,
          ],
        );
        return true;
      } catch (err) {
        console.error(`журнал: не записан, ${(err as Error).message.split("\n")[0]}`);
        return false;
      }
    },
  };
}

export type Journal = ReturnType<typeof createJournal>;

import { stripHtml } from "@techfriends-eng/toolkit/ingest";
import type { SiteConfig } from "../config/site.ts";
import { parseJson, type Llm } from "../llm/client.ts";
import { render } from "../prompts/render.ts";
import { nowIso, type Db } from "../store/db.ts";

/** Оценка пачки — JSON-массив; рассуждение входит в тот же потолок (как у плана, python 1854). */
export const SELECT_MAX_TOKENS = 32_000;

/** Отбор через LLM: оценка пула один раз на кандидата и добор тем до select.perRun. */

const BATCH = 40;

/** Столько ответов модели без числовой оценки — и кандидат получает 0/0: дальше за него не платим. */
export const SCORE_TRIES = 3;

type Scored = { id: number; relevance?: unknown; depth?: unknown; reason?: string };

/** Оценка числом (или числом в строке); иначе null. NaN в SQLite стал бы NULL, и кандидат ушёл бы модели снова. */
function grade(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) : null;
}

export async function score(
  db: Db,
  cfg: SiteConfig,
  llm: Llm,
  promptDirs: string | string[],
): Promise<number> {
  const rows = db
    .prepare(
      "SELECT id, source_id, kind, title, summary FROM candidates WHERE status = 'new' AND score_relevance IS NULL ORDER BY published DESC",
    )
    .all() as { id: number; source_id: string; kind: string; title: string; summary: string }[];
  const upd = db.prepare(
    "UPDATE candidates SET score_relevance = ?, score_depth = ?, score_reason = ?, scored_at = ? WHERE id = ?",
  );
  const miss = db.prepare("UPDATE candidates SET score_tries = score_tries + 1 WHERE id = ?");
  const giveUp = db.prepare(
    `UPDATE candidates SET score_relevance = 0, score_depth = 0, score_reason = ?, scored_at = ?
      WHERE id = ? AND score_tries >= ${SCORE_TRIES}`,
  );
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const items = chunk.map((r) => ({
      id: r.id,
      source: r.source_id,
      kind: r.kind,
      title: r.title,
      summary: stripHtml(r.summary).replace(/\s+/g, " ").slice(0, 500),
    }));
    const { system, user } = render(promptDirs, "select", cfg, { items: JSON.stringify(items) });
    const answer = parseJson<Scored[]>(await llm.ask("select", system, user, SELECT_MAX_TOKENS));
    const unscored = new Set(chunk.map((r) => r.id));
    const at = nowIso();
    for (const a of answer) {
      const relevance = grade(a.relevance);
      const depth = grade(a.depth);
      if (relevance === null || depth === null || !unscored.delete(a.id)) continue;
      upd.run(relevance, depth, String(a.reason ?? "").slice(0, 500), at, a.id);
    }
    for (const id of unscored) {
      miss.run(id);
      giveUp.run(`модель не дала оценку за ${SCORE_TRIES} ответа`, at, id);
    }
  }
  return rows.length;
}

/** Добирает темы до perRun с учётом незаконченных (picked, drafted) из прошлых запусков. */
/** `limit` — не больше стольких тем за вызов: замена снятой темы берёт одну (ADR 0004). */
export function pick(db: Db, cfg: SiteConfig, limit = Infinity): number[] {
  const busy = (
    db
      .prepare("SELECT count(*) AS n FROM candidates WHERE status IN ('picked', 'drafted')")
      .get() as { n: number }
  ).n;
  const room = Math.min(cfg.select.perRun - busy, limit);
  if (room <= 0) return [];
  const ids = (
    db
      .prepare(
        `SELECT id FROM candidates WHERE status = 'new' AND score_relevance >= ? AND score_depth >= ?
         ORDER BY score_relevance + score_depth DESC, published DESC LIMIT ?`,
      )
      .all(cfg.select.minRelevance, cfg.select.minDepth, room) as { id: number }[]
  ).map((r) => r.id);
  const mark = db.prepare("UPDATE candidates SET status = 'picked' WHERE id = ?");
  for (const id of ids) mark.run(id);
  return ids;
}

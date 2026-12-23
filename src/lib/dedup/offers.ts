import { stripHtml } from "@techfriends-eng/toolkit/ingest";
import type { SiteConfig } from "../config/site.ts";
import type { Query } from "../journal/journal.ts";
import type { Db } from "../store/db.ts";

/**
 * ADR 0005: лучшее со спутниковых лент сначала предлагается bigdataschool.ru. Кандидат с оценкой от
 * select.bdsMinRelevance / bdsMinDepth не идёт в черновик спутника: строка в `sat.bds_offers`, статус
 * `bds_offer`. Карточку с кнопками шлёт Stack Radar (трек «Лонгрид BDS») и пишет решение туда же.
 * Каждый отбор сверяет решения: approved — `radar` (материал у BDS), rejected/expired — `new`
 * (обычный отбор спутника), pending — ждёт. Ключ — url_hash: два спутника с одним материалом дают одно
 * предложение и читают одно решение. В режиме offers (конфиг `bds`, ADR 0005 п. 5) спутника нет:
 * rejected/expired — `skip` с `skip_reason = bds_declined`.
 */

export const BDS_DECLINED = "bds_declined";

/**
 * Предложение без ответа спутник через столько дней забирает сам. Отсчёт — от показа карточки, а пока её не было, от
 * предложения: карточки уходят по несколько штук, и показанная на 13-й день иначе уехала бы спутнику с живыми
 * кнопками. Просроченную карточку Stack Radar закрывает сам (`expired`, 7 дней), это страховка на его простой.
 */
export const OFFER_FALLBACK_DAYS = 14;

export const OFFER_SELECT_SQL = `SELECT url_hash, status, offered_at, card_sent_at FROM sat.bds_offers WHERE url_hash = ANY($1)`;

export const OFFER_INSERT_SQL = `INSERT INTO sat.bds_offers
  (site, candidate_id, url, url_hash, title, summary, source_id, source_kind, score_relevance, score_depth, reason)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  ON CONFLICT (url_hash) DO NOTHING`;

/** Материал тем временем разобрали BDS или основной контур: карточка по нему не нужна. Показанную решает автор. */
export const OFFER_CLOSE_SQL = `UPDATE sat.bds_offers SET status = 'expired', decided_at = now()
  WHERE status = 'pending' AND card_sent_at IS NULL AND url_hash = ANY($1)`;

type Row = {
  id: number;
  url_hash: string;
  url: string;
  source_id: string;
  kind: string;
  title: string;
  summary: string;
  score_relevance: number;
  score_depth: number;
  score_reason: string | null;
  status: string;
};

export type OfferStats = {
  offered: number;
  queued: number;
  pending: number;
  bds: number;
  returned: number;
};

export async function syncBdsOffers(
  db: Db,
  cfg: SiteConfig,
  query: Query,
  now = new Date(),
  /** Сколько новых предложений за вызов; 0 — только сверить решения. */
  bdsPerRun = cfg.select.bdsPerRun,
): Promise<OfferStats> {
  const { bdsMinRelevance, bdsMinDepth } = cfg.select;
  const taken = db
    .prepare(
      "SELECT url_hash FROM candidates WHERE status IN ('bds', 'radar') AND score_relevance >= ? AND score_depth >= ?",
    )
    .all(bdsMinRelevance, bdsMinDepth) as { url_hash: string }[];
  if (taken.length) await query(OFFER_CLOSE_SQL, [taken.map((r) => r.url_hash)]);
  const rows = db
    .prepare(
      `SELECT id, url_hash, url, source_id, kind, title, summary, score_relevance, score_depth, score_reason, status
         FROM candidates
        WHERE status = 'bds_offer'
           OR (status = 'new' AND score_relevance >= ? AND score_depth >= ?)
        ORDER BY score_relevance + score_depth DESC, published DESC`,
    )
    .all(bdsMinRelevance, bdsMinDepth) as Row[];
  const stats: OfferStats = { offered: 0, queued: 0, pending: 0, bds: 0, returned: 0 };
  if (rows.length === 0) return stats;

  const res = (await query(OFFER_SELECT_SQL, [rows.map((r) => r.url_hash)])) as {
    rows: {
      url_hash: string;
      status: string;
      offered_at: string | Date;
      card_sent_at?: string | Date | null;
    }[];
  };
  const known = new Map(res.rows.map((r) => [r.url_hash, r]));
  const setStatus = db.prepare("UPDATE candidates SET status = ? WHERE id = ?");
  const decline = db.prepare(
    `UPDATE candidates SET status = 'skip', skip_reason = '${BDS_DECLINED}' WHERE id = ?`,
  );
  const fallback = now.getTime() - OFFER_FALLBACK_DAYS * 86_400_000;

  for (const r of rows) {
    const offer = known.get(r.url_hash);
    if (!offer) {
      // Ещё не предлагали (или строку снесли руками): предложить, не больше bdsPerRun за отбор.
      // Сверх лимита — очередь: статус bds_offer без строки, спутник её не берёт, предложит следующий отбор.
      if (stats.offered >= bdsPerRun) {
        if (r.status !== "bds_offer") setStatus.run("bds_offer", r.id);
        stats.queued++;
        continue;
      }
      await query(OFFER_INSERT_SQL, [
        cfg.siteId,
        r.id,
        r.url,
        r.url_hash,
        r.title,
        stripHtml(r.summary).replace(/\s+/g, " ").trim().slice(0, 1000),
        r.source_id,
        r.kind,
        r.score_relevance,
        r.score_depth,
        (r.score_reason ?? "").slice(0, 500),
      ]);
      setStatus.run("bds_offer", r.id);
      stats.offered++;
      continue;
    }
    if (offer.status === "approved") {
      setStatus.run("radar", r.id);
      stats.bds++;
    } else if (
      offer.status === "pending" &&
      new Date(offer.card_sent_at ?? offer.offered_at).getTime() > fallback
    ) {
      if (r.status !== "bds_offer") setStatus.run("bds_offer", r.id);
      stats.pending++;
    } else {
      // rejected, expired или без ответа за OFFER_FALLBACK_DAYS: материал у спутника,
      // в режиме offers спутника нет — тема снята.
      if (cfg.mode === "offers") {
        decline.run(r.id);
        stats.returned++;
      } else if (r.status !== "new") {
        setStatus.run("new", r.id);
        stats.returned++;
      }
    }
  }
  return stats;
}

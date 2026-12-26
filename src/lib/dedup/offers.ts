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
 * предложение и читают одно решение. `taken` — BDS сослался на материал сам, раньше решения по карточке: предложение
 * закрыто, темы нет ни у кого. Это не `expired`: тот отдаёт тему спутнику. В режиме offers (конфиг `bds`, ADR 0005 п. 5) спутника нет:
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

/** Предложения, которых ещё ждёт карточка или решение, любого сайта. */
export const OFFER_PENDING_SQL = `SELECT url_hash FROM sat.bds_offers WHERE status = 'pending'`;

/** Условие на статус — в самом update: решение, принятое кнопкой секундой раньше, не перезаписывается. */
export const OFFER_TAKEN_SQL = `UPDATE sat.bds_offers SET status = 'taken', decided_at = now()
  WHERE status = 'pending' AND url_hash = ANY($1) RETURNING url_hash`;

/** Всё, что осталось за BDS, любого сайта: взято по карточке (`approved`) или разобрано им самим (`taken`). */
export const OFFER_HELD_LIST_SQL = `SELECT url_hash FROM sat.bds_offers WHERE status IN ('approved', 'taken')`;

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
  /** Закрыто предложений, чей материал BDS уже разобрал сам (любого сайта). */
  taken?: number;
  /** Таблица ещё без статуса `taken`: предложения остались открытыми, остальная сверка прошла. */
  taken_error?: string;
};

/**
 * Закрыть предложения, на материал которых bigdataschool.ru уже ссылается: карточка по ним лишняя. Индекс ссылок BDS у
 * каждого сайта полный, поэтому закрываются и чужие предложения: спутник делает отбор раз в неделю, bds — каждым тактом.
 */
async function closeTaken(db: Db, query: Query, stats: OfferStats): Promise<void> {
  const { rows } = (await query(OFFER_PENDING_SQL, [])) as { rows: { url_hash: string }[] };
  const linked = db.prepare("SELECT 1 FROM bds_links WHERE url_hash = ? LIMIT 1");
  const taken = rows.map((r) => r.url_hash).filter((h) => linked.get(h));
  if (!taken.length) return;
  try {
    const res = (await query(OFFER_TAKEN_SQL, [taken])) as { rows: unknown[] };
    stats.taken = res.rows.length;
  } catch (err) {
    // 23514 — CHECK таблицы без `taken`: ops/bds_offers_taken.sh ставится последним, после пакета на всех сайтах.
    if ((err as { code?: string }).code !== "23514") throw err;
    stats.taken_error = "статуса taken нет в таблице, нужен ops/bds_offers_taken.sh";
  }
}

/**
 * Снять свои темы, которые остались за BDS. С любой оценкой: порог предложений выше порога обычного отбора, и сайт, оценивший
 * материал скромнее, взял бы его, пока ссылка BDS не дошла до его индекса.
 */
async function dropHeld(db: Db, query: Query, stats: OfferStats): Promise<void> {
  const { rows } = (await query(OFFER_HELD_LIST_SQL, [])) as { rows: { url_hash: string }[] };
  const drop = db.prepare(
    "UPDATE candidates SET status = 'radar' WHERE url_hash = ? AND status IN ('new', 'bds_offer')",
  );
  for (const r of rows) stats.bds += Number(drop.run(r.url_hash).changes);
}

export async function syncBdsOffers(
  db: Db,
  cfg: SiteConfig,
  query: Query,
  now = new Date(),
  /** Сколько новых предложений за вызов; 0 — только сверить решения. */
  bdsPerRun = cfg.select.bdsPerRun,
): Promise<OfferStats> {
  const { bdsMinRelevance, bdsMinDepth, minRelevance, minDepth } = cfg.select;
  const stats: OfferStats = { offered: 0, queued: 0, pending: 0, bds: 0, returned: 0 };
  await closeTaken(db, query, stats);
  await dropHeld(db, query, stats);
  // Спутник сверяет всё, что может взять в черновик, а не только темы от порога предложений: материал с низкой оценкой
  // мог предложить другой сайт, и пока карточка у BDS, тема ждёт. В режиме offers черновиков нет, сверять такие незачем.
  const drafts = cfg.mode === "offers" ? 0 : 1;
  const rows = db
    .prepare(
      `SELECT id, url_hash, url, source_id, kind, title, summary, score_relevance, score_depth, score_reason, status
         FROM candidates
        WHERE status = 'bds_offer'
           OR (status = 'new' AND ((score_relevance >= ? AND score_depth >= ?)
                                   OR (? AND score_relevance >= ? AND score_depth >= ?)))
        ORDER BY score_relevance + score_depth DESC, published DESC`,
    )
    .all(bdsMinRelevance, bdsMinDepth, drafts, minRelevance, minDepth) as Row[];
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
    if (!offer && !(r.score_relevance >= bdsMinRelevance && r.score_depth >= bdsMinDepth)) {
      // До порога предложений не дотягивает, и другой сайт её не предлагал (или строку снесли руками): обычный отбор.
      if (r.status !== "new") {
        setStatus.run("new", r.id);
        stats.returned++;
      }
      continue;
    }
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
    if (offer.status === "approved" || offer.status === "taken") {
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

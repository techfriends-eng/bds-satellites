import { parseFeed, type FeedItem } from "@techfriends-eng/toolkit/ingest";
import type { Source, SiteConfig } from "../config/site.ts";
import { distance, simhash, urlHash, words } from "../dedup/keys.ts";
import { nowIso, type Db } from "../store/db.ts";

/** Сбор лент сайта в пул кандидатов. Одна лента с ошибкой не валит сбор. */

export type FeedResult = {
  sourceId: string;
  total: number;
  added: number;
  dups: number;
  error?: string;
  /** Сколько раз ленту запрашивали в этом сборе (1 — без повторов). */
  attempts?: number;
};
export type FetchFeed = (url: string, timeoutMs: number) => Promise<string>;

export function storeItems(db: Db, cfg: SiteConfig, src: Source, items: FeedItem[]): FeedResult {
  const res: FeedResult = { sourceId: src.id, total: items.length, added: 0, dups: 0 };
  const { simhashMaxDistance, simhashMinWords } = cfg.collect;
  // Сверяем только с другими лентами: внутри одной ленты похожи серии (патч-релизы), а не копии.
  const others = db.prepare(
    "SELECT id, simhash FROM candidates WHERE simhash IS NOT NULL AND dup_of IS NULL AND source_id != ?",
  );
  others.setReadBigInts(true);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO candidates
       (url_hash, url, source_id, kind, title, summary, body, published, fetched_at, simhash, dup_of, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // До toolkit 0.29 адреса Atom приходили с «&amp;», и ключ считался от них: та же статья не новая. Числовую запись
  // «&#38;» не сверяем: ключ терял всё после «#» и совпал бы с чужими статьями того же адреса.
  const known = db.prepare("SELECT 1 FROM candidates WHERE url_hash = ?");
  for (const item of items) {
    if (!item.url) continue;
    if (item.url.includes("&") && known.get(urlHash(item.url.replaceAll("&", "&amp;")))) continue;
    const summary = item.summary || item.body || "";
    const tokens = words(`${item.title} ${summary}`);
    const fp = tokens.length >= simhashMinWords ? simhash(tokens) : null;
    let dupOf: number | null = null;
    if (fp !== null) {
      for (const row of others.all(src.id) as { id: bigint; simhash: bigint }[]) {
        if (distance(fp, row.simhash) <= simhashMaxDistance) {
          dupOf = Number(row.id);
          break;
        }
      }
    }
    const r = insert.run(
      urlHash(item.url),
      item.url,
      src.id,
      src.kind,
      item.title.trim(),
      summary,
      item.body,
      item.publishedAt,
      nowIso(),
      fp,
      dupOf,
      dupOf ? "dup" : "new",
    );
    if (r.changes) {
      res.added++;
      if (dupOf) res.dups++;
    }
  }
  return res;
}

/**
 * Повторять ли ленту: 5xx, 429 и сетевые сбои (таймаут, DNS, обрыв) обычно проходят сами.
 * 4xx и битый XML повтором не лечатся.
 */
export function retryable(error: string): boolean {
  return /^HTTP (5\d\d|429)\b/.test(error) || /^fetch /.test(error);
}

/** Код ошибки ленты для сводки такта: «503», «429», «net», «parse». */
export function errorCode(error: string): string {
  const http = /^HTTP (\d{3})\b/.exec(error);
  if (http) return http[1];
  return /^fetch /.test(error) ? "net" : "parse";
}

export type CollectOptions = {
  /** Пауза перед повтором; в тестах подменяется. */
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function collect(
  db: Db,
  cfg: SiteConfig,
  fetchFeed: FetchFeed,
  only?: Set<string>,
  opts: CollectOptions = {},
): Promise<FeedResult[]> {
  const sleep = opts.sleep ?? realSleep;
  const log = db.prepare(
    "INSERT INTO feed_runs (at, source_id, total, new, dups, error) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const fetchOne = async (src: Source, attempts: number): Promise<FeedResult> => {
    try {
      const items = parseFeed(await fetchFeed(src.url, cfg.collect.timeoutMs));
      return { ...storeItems(db, cfg, src, items), attempts };
    } catch (err) {
      return {
        sourceId: src.id,
        total: 0,
        added: 0,
        dups: 0,
        attempts,
        error: String((err as Error).message)
          .split("\n")[0]
          .slice(0, 300),
      };
    }
  };
  const sources = cfg.sources.filter((src) => !only || only.has(src.id));
  const results = new Map<string, FeedResult>();
  for (const src of sources) results.set(src.id, await fetchOne(src, 1));
  // Повторы проходом по упавшим лентам: сбой у источника обычно общий для всех его лент,
  // поэтому одна пауза на всех, а не на каждую ленту.
  for (const [i, delay] of cfg.collect.retryDelaysMs.entries()) {
    const failed = sources.filter((src) => {
      const e = results.get(src.id)?.error;
      return e !== undefined && retryable(e);
    });
    if (!failed.length) break;
    await sleep(delay);
    for (const src of failed) results.set(src.id, await fetchOne(src, i + 2));
  }
  const out = sources.map((src) => results.get(src.id) as FeedResult);
  for (const res of out) {
    log.run(nowIso(), res.sourceId, res.total, res.added, res.dups, res.error ?? null);
  }
  return out;
}

/** Сводка ошибок для sat.runs: коды, число лент с повтора и какие именно ленты упали. */
export function feedErrorStats(res: FeedResult[]): {
  feed_errors: number;
  feed_error_codes: Record<string, number>;
  feed_retried_ok: number;
  feed_failed: string[];
} {
  const codes: Record<string, number> = {};
  for (const r of res)
    if (r.error) codes[errorCode(r.error)] = (codes[errorCode(r.error)] ?? 0) + 1;
  // Какие именно ленты упали. Без этого списка «16 лент из 18 с кодом 503» не сводится к источнику:
  // с 09.12 по 18.12 так падал только средний такт bds (10:5x МСК), а ночной и вечерний были чисты,
  // и разобрать, бьётся ли это по конкретным каналам или по всем подряд, было нечем (находка 18.12).
  // Список отсортирован, чтобы такты сравнивались между собой, и срезан — чтобы строка в sat.runs
  // не росла без предела при большом каталоге лент.
  const failed = res
    .filter((r) => r.error)
    .map((r) => r.sourceId)
    .sort();
  return {
    feed_errors: failed.length,
    feed_error_codes: codes,
    feed_retried_ok: res.filter((r) => !r.error && (r.attempts ?? 1) > 1).length,
    feed_failed: failed.slice(0, 50),
  };
}

import type { Db } from "../store/db.ts";
import { markBds } from "./bds.ts";
import { urlHash } from "./keys.ts";

/**
 * Сверка с основным контуром: кандидат, который Stack Radar предложил, одобрил или опубликовал,
 * спутник не берёт. Отсеянное основным контуром (rejected, expired) брать можно.
 * Роль sat_reader видит только нужные колонки articles; pg_hba пускает её только с progon.
 */
export const TAKEN_SQL = `SELECT url FROM articles
  WHERE pick_status IN ('approved', 'offered', 'debug') OR wp_url IS NOT NULL`;

/** Пометка в `skip_reason`: тема у Stack Radar. Одобренное предложение (`radar` из offers.ts) её не имеет. */
export const HELD_BY_RADAR = "stack_radar";

export type QueryUrls = () => Promise<string[]>;

/**
 * Тема снята, только пока материал у Stack Radar: «предложено» — временный признак. Новость отклонили или она
 * просрочилась — тема возвращается в `new` и идёт обычным путём (предотбор снимет устаревшую). Снятые до этой пометки
 * не возвращаются: от одобренных предложений их не отличить.
 * Ответ — сколько тем снято: `radar` — держит Stack Radar, `bds` — вернувшиеся от него, но уже разобранные BDS.
 */
export async function markRadar(
  db: Db,
  takenUrls: QueryUrls,
): Promise<{ radar: number; bds: number }> {
  const taken = new Set((await takenUrls()).map(urlHash));
  // `bds_offer` тоже: пока тема ждёт в очереди предложений, её мог взять основной контур.
  const rows = db
    .prepare("SELECT id, url_hash FROM candidates WHERE status IN ('new', 'bds_offer')")
    .all() as { id: number; url_hash: string }[];
  const mark = db.prepare("UPDATE candidates SET status = 'radar', skip_reason = ? WHERE id = ?");
  let n = 0;
  for (const r of rows) {
    if (taken.has(r.url_hash)) {
      mark.run(HELD_BY_RADAR, r.id);
      n++;
    }
  }
  // Пустой ответ — скорее потерянные права на таблицу, чем пустой Stack Radar: ничего не возвращаем.
  if (taken.size === 0) return { radar: n, bds: 0 };
  const held = db
    .prepare("SELECT id, url_hash FROM candidates WHERE status = 'radar' AND skip_reason = ?")
    .all(HELD_BY_RADAR) as { id: number; url_hash: string }[];
  const release = db.prepare(
    "UPDATE candidates SET status = 'new', skip_reason = NULL WHERE id = ?",
  );
  for (const r of held) if (!taken.has(r.url_hash)) release.run(r.id);
  // Пока тема ждала у Stack Radar, BDS мог разобрать материал: сверка с его ссылками снятые темы не видела.
  return { radar: n, bds: markBds(db) };
}

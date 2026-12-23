import type { SiteConfig } from "../config/site.ts";
import type { Db } from "../store/db.ts";
import { courseLinks } from "./courses.ts";
import { fingerprint, isOurs, pendingMark, type PostSnapshot } from "./seen.ts";
import { postGone } from "./wp.ts";

/**
 * `sat relink [--apply]`: ссылки на курсы в постах конвейера (drafts.wp_post_id и sat adopt) — на курсы
 * bigdataschool.ru с UTM (решение автора 2026-12-01). Только посты конвейера: старые посты сайта не трогаем.
 * Без --apply — только отчёт. Тело берётся из WP (`content.raw`), а не из черновика: автор мог править пост.
 * `extra` (`--post 1,2`) — посты аккаунта конвейера, которых нет в state.db (kafka 9184: state пересоздан).
 */
export type RelinkDeps = {
  db: Db;
  cfg: SiteConfig;
  entry: (id: number) => Promise<{ slug: string; status: string }>;
  raw: (id: number) => Promise<string>;
  write: (id: number, html: string) => Promise<void>;
};

export type RelinkRow = {
  post: number;
  status: string;
  changed: number;
  replaced: { from: string; to: string }[];
  unknown: string[];
  written?: boolean;
  error?: string;
};

export function relinkPosts(db: Db): number[] {
  const rows = db
    .prepare(
      `SELECT wp_post_id AS id FROM drafts WHERE wp_post_id IS NOT NULL
       UNION SELECT wp_post_id FROM adopted ORDER BY 1`,
    )
    .all() as { id: number }[];
  return rows.map((r) => r.id);
}

/**
 * Запись тела с обновлением отпечатка (publish/seen.ts): иначе следующий такт принял бы новые ссылки за
 * правку автора. Пост, который автор уже правил, остаётся правленым: отпечаток не трогаем.
 */
export async function writeSeen(
  db: Db,
  snapshot: (id: number) => Promise<PostSnapshot>,
  write: () => Promise<void>,
  id: number,
  html: string,
): Promise<void> {
  const row = db.prepare("SELECT wp_seen FROM drafts WHERE wp_post_id = ?").get(id) as
    | { wp_seen: string | null }
    | undefined;
  const before = row?.wp_seen ? await snapshot(id) : null;
  if (!before || !isOurs(before, row!.wp_seen!)) return write();
  const see = db.prepare("UPDATE drafts SET wp_seen = ? WHERE wp_post_id = ?");
  see.run(pendingMark(fingerprint(before), html), id);
  await write();
  see.run(fingerprint(await snapshot(id)), id);
}

export async function relink(
  deps: RelinkDeps,
  apply: boolean,
  extra: number[] = [],
): Promise<RelinkRow[]> {
  const out: RelinkRow[] = [];
  const ids = [...new Set([...relinkPosts(deps.db), ...extra])].sort((a, b) => a - b);
  for (const id of ids) {
    try {
      const e = await deps.entry(id);
      if (e.status === "trash") continue;
      const raw = await deps.raw(id);
      const res = courseLinks(raw, deps.cfg, e.slug);
      if (res.html === raw && !res.unknown.length) continue;
      const row: RelinkRow = {
        post: id,
        status: e.status,
        changed: res.html === raw ? 0 : res.html.split("utm_medium=").length - 1,
        replaced: res.replaced,
        unknown: res.unknown,
      };
      if (apply && res.html !== raw) {
        await deps.write(id, res.html);
        row.written = true;
      }
      out.push(row);
    } catch (err) {
      if (postGone(err)) continue; // пост удалён в WP насовсем
      out.push({
        post: id,
        status: "?",
        changed: 0,
        replaced: [],
        unknown: [],
        error: (err as Error).message.slice(0, 200),
      });
    }
  }
  return out;
}

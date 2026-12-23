import { createHash } from "node:crypto";

/**
 * Правки автора в посте, который ещё не вышел. Тема `ready` публикуется каждым тактом, и раньше такт
 * молча возвращал свой текст поверх правок. Теперь после каждой записи в WP конвейер запоминает
 * отпечаток поста (`drafts.wp_seen`) и перед следующей сверяет: пост изменился — его правил человек.
 *
 * Отпечаток снимается с ответа WP, а не с отправленного текста: роли без `unfiltered_html` WordPress
 * чистит HTML при сохранении, и сравнение с отправленным видело бы правку там, где её нет.
 */
export type PostSnapshot = {
  status: string;
  title: string;
  content: string;
  featuredMedia: number;
  tags: number[];
  seo: string[];
};

const sha = (text: string) => createHash("sha1").update(text).digest("hex");

/** Всё, что конвейер пишет в пост и потому мог бы затереть. Статус и дату он не меняет. */
export function fingerprint(p: PostSnapshot): string {
  return sha(
    JSON.stringify([p.title, p.content, p.featuredMedia, [...p.tags].sort((a, b) => a - b), p.seo]),
  );
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', nbsp: " ", amp: "&" };

/**
 * Видимый текст и адреса ссылок. Для сверки прочитанного из WP с тем, что отправили: роли без
 * `unfiltered_html` WordPress вырезает `<wbr>`, правит стили и сущности, картинки до загрузки стоят
 * заглушкой, поэтому разметка в сравнении не участвует.
 */
export function textPrint(html: string): string {
  const plain = (s: string) =>
    s
      .replace(/&#(\d+|x[\da-f]+);/gi, (m, n: string) => {
        const code = Number(/^x/i.test(n) ? `0${n}` : n);
        return code <= 0x10ffff ? String.fromCodePoint(code) : m;
      })
      .replace(/&(lt|gt|quot|nbsp);/g, (_m, n: string) => ENTITIES[n])
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  const body = html.replace(/<!--[\s\S]*?-->/g, "");
  const links = [...body.matchAll(/\bhref="([^"]*)"/g)].map((m) => plain(m[1]));
  return sha(JSON.stringify([plain(body.replace(/<\/?[a-zA-Z][^>]*>/g, "")), links]));
}

/**
 * Отметка «запись начата»: отпечаток поста до неё и отпечаток отправленного текста. Ответ WP мог
 * потеряться, тогда следующий такт узнаёт свой пост и до записи, и после. С заголовком сверяется и он.
 */
export function pendingMark(before: string | null, sentHtml: string, title?: string): string {
  const mark = `pending:${before ?? ""}:${textPrint(sentHtml)}`;
  return title === undefined ? mark : `${mark}:${textPrint(title)}`;
}

/** Пост такой, каким его оставила последняя запись конвейера (или начатая и прерванная). */
export function isOurs(post: PostSnapshot, seen: string): boolean {
  if (!seen.startsWith("pending:")) return fingerprint(post) === seen;
  const [, before, sent, title] = seen.split(":");
  if (fingerprint(post) === before) return true;
  return textPrint(post.content) === sent && (!title || textPrint(post.title) === title);
}

/**
 * Почему пост трогать нельзя; null — он такой, каким его оставил конвейер.
 * `seen` пуст у постов, записанных до появления отпечатка: их сверяем с текстом, который ушёл бы сейчас.
 */
export function authorEdit(
  post: PostSnapshot,
  seen: string | null,
  wpStatus: string | null,
  now: { title: string; html: string },
): string | null {
  if (wpStatus === "future" && ["draft", "pending", "private"].includes(post.status))
    return `пост снят с расписания вручную (${post.status})`;
  const edited = "пост изменён в WP вручную";
  const same = seen
    ? isOurs(post, seen)
    : textPrint(post.title) === textPrint(now.title) &&
      textPrint(post.content) === textPrint(now.html);
  return same ? null : edited;
}

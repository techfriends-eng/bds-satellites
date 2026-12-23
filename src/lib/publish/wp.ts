import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { WpError, type WpClient, type WpCredentials } from "@techfriends-eng/toolkit/wp";
import type { SiteConfig } from "../config/site.ts";
import type { GatesReport } from "../gates/run.ts";
import { draftPaths } from "../generate/draft.ts";
import type { Db } from "../store/db.ts";
import { parseVisuals } from "@techfriends-eng/toolkit/visuals";
import { leadTermsOf, normalizeArticle } from "../article/html.ts";
import { pickSlot } from "./slot.ts";
import { courseLinks } from "./courses.ts";
import { authorEdit, fingerprint, isOurs, pendingMark, type PostSnapshot } from "./seen.ts";
import { adoptedPost } from "../sources/adopt.ts";

/*
 * Статья в WordPress сайта через toolkit/wp. Пост создаётся черновиком. При publish.status future
 * черновик, прошедший все проверки, встаёт в расписание WP (ToDo 98, время — publish/slot.ts).
 * Картинки (схемы и превью) — в медиатеку, TODO_IMAGE заменяется адресом. Ссылки на курсы ведут на
 * bigdataschool.ru с UTM (publish/courses.ts). В WP уходит только статья, прошедшая все проверки (ADR 0004, решение автора 21.11):
 * провал не создаёт пост и не обновляет уже созданный, тема дорабатывается или снимается конвейером.
 * Стиль (STYLE_ITEMS линтера) проверяется заново: gates.json мог устареть с прошлого релиза.
 * Повторная публикация обновляет тот же пост (drafts.wp_post_id) и ставит обложку, если она появилась.
 */

export function gateNote(report: GatesReport | null): string {
  if (!report) return "<!-- sat: проверки не запускались -->\n";
  if (report.ok) return "";
  const lines = [
    ...Object.entries(report.checks)
      .filter(([, v]) => !v.ok)
      .map(([k, v]) => `${k}: ${v.detail}`),
    ...report.review.filter((i) => i.severity === "high").map((i) => i.problem),
  ].map((l) => `- ${l.replace(/--/g, "—")}`);
  return `<!-- sat: проверки не пройдены, статья не для публикации как есть\n${lines.join("\n")}\n-->\n`;
}

export function titleOf(meta: string, fallback: string): string {
  return meta.match(/\*\*Заголовок статьи:\*\*\s*(.+)/)?.[1].trim() ?? fallback;
}

/** Блок «## SEO» метаданных (sat-delta). Ключевые слова — через запятую, главный ключ первым. */
export function seoOf(meta: string): { title: string; description: string; keywords: string[] } {
  const block = meta.split(/^## SEO\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  const field = (name: string) =>
    block.match(new RegExp(`^\\s*-\\s*\\*\\*${name}:\\*\\*\\s*(.+)$`, "m"))?.[1].trim() ?? "";
  return {
    title: field("Title"),
    description: field("Description"),
    keywords: field("Keywords")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  };
}

/** Ключи Yoast, которые пишет публикация. Тот же набор, что у блога (wiki_visualizer wordpress.sh). */
export const YOAST_KEYS = [
  "_yoast_wpseo_title",
  "_yoast_wpseo_metadesc",
  "_yoast_wpseo_focuskw",
  "_yoast_wpseo_primary_category",
] as const;

/** Поля Yoast, которые шлёт обновление поста (без главной рубрики, см. withoutPrimary). */
const SEEN_YOAST = YOAST_KEYS.filter((k) => k !== "_yoast_wpseo_primary_category");

export function yoastMeta(
  seo: ReturnType<typeof seoOf>,
  categories: number[],
): Record<string, string> {
  const meta: Record<string, string> = {};
  if (seo.title) meta._yoast_wpseo_title = seo.title;
  if (seo.description) meta._yoast_wpseo_metadesc = seo.description;
  if (seo.keywords[0]) meta._yoast_wpseo_focuskw = seo.keywords[0];
  if (categories[0]) meta._yoast_wpseo_primary_category = String(categories[0]);
  return meta;
}

function withoutPrimary(meta?: Record<string, string>): Record<string, string> | undefined {
  if (!meta) return meta;
  const { _yoast_wpseo_primary_category: _, ...rest } = meta;
  return rest;
}

export type Published = { id: number; link: string; status: string };

/** Пост удалён в WP насовсем: REST отвечает 404 `rest_post_invalid_id` (корзина отдаёт 200 со status trash). */
export function postGone(err: unknown): boolean {
  return (
    err instanceof WpError && err.status === 404 && err.message.includes("rest_post_invalid_id")
  );
}

/** REST WP мимо toolkit/wp: корзины, смены статуса и полей записи одним запросом в нём нет. Ошибка — WpError, как у toolkit. */
async function wpRest(
  baseUrl: string,
  creds: WpCredentials,
  method: "DELETE" | "GET" | "POST",
  path: string,
  doFetch: typeof fetch,
  body?: unknown,
): Promise<Response> {
  return doFetch(`${baseUrl.replace(/\/+$/, "")}/wp-json/wp/v2/posts${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      Authorization: `Basic ${Buffer.from(`${creds.username}:${creds.appPassword}`).toString("base64")}`,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
}

/**
 * Пост в корзину WP (REST DELETE без force). 410 `rest_already_trashed` — уже в корзине, это не
 * ошибка. 404 ловит postGone, 403 `rest_cannot_delete` — роль не даёт удалять (author и расписание).
 */
export async function trashPost(
  baseUrl: string,
  creds: WpCredentials,
  postId: number,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const res = await wpRest(baseUrl, creds, "DELETE", `/${postId}`, doFetch);
  if (res.ok) return;
  const body = await res.text();
  if (res.status === 410 && body.includes("rest_already_trashed")) return;
  throw new WpError(`DELETE posts/${postId}`, res.status, body);
}

/** Пост из расписания (или на проверке) — в черновик: брак не выйдет по дате. */
export async function unschedulePost(
  baseUrl: string,
  creds: WpCredentials,
  postId: number,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const res = await wpRest(baseUrl, creds, "POST", `/${postId}`, doFetch, { status: "draft" });
  if (!res.ok) throw new WpError(`POST posts/${postId} status=draft`, res.status, await res.text());
}

/** Пост как он сейчас в WP: поля, которые пишет конвейер (publish/seen.ts). */
export async function postSnapshot(
  baseUrl: string,
  creds: WpCredentials,
  postId: number,
  doFetch: typeof fetch = fetch,
): Promise<PostSnapshot> {
  const res = await wpRest(baseUrl, creds, "GET", `/${postId}?context=edit`, doFetch);
  if (!res.ok) throw new WpError(`GET posts/${postId}`, res.status, await res.text());
  const p = (await res.json()) as {
    status?: string;
    title?: { raw?: string };
    content?: { raw?: string };
    featured_media?: number;
    tags?: number[];
    meta?: Record<string, unknown>;
  };
  // Без raw отпечаток был бы одинаковым у любого текста: это сбой, а не «правок нет».
  if (typeof p.content?.raw !== "string" || typeof p.title?.raw !== "string" || !p.status)
    throw new Error(`GET posts/${postId}: в ответе нет content.raw, title.raw или status`);
  return {
    status: p.status,
    title: p.title.raw,
    content: p.content.raw,
    featuredMedia: p.featured_media ?? 0,
    tags: p.tags ?? [],
    seo: SEEN_YOAST.map((k) => String(p.meta?.[k] ?? "")),
  };
}

type PublishDeps = {
  db: Db;
  cfg: SiteConfig;
  wp: WpClient;
  creds: WpCredentials;
  styleFailures: (dir: string, slug: string) => string[];
  /** Пост как он сейчас в WP (postSnapshot): по нему видны правки автора. */
  snapshot: (postId: number) => Promise<PostSnapshot>;
  /** `sat publish <id> --force`: автор согласен заменить свои правки версией конвейера. */
  overwrite?: boolean;
  /** Черновик темы, созданный раньше, номер которого до базы не дошёл (`markedDraft`). */
  findLost: (candidateId: number) => Promise<Published | null>;
  /** Занятые даты сайта (`date_gmt`) для расписания: читаются один раз за прогон, пополняются. */
  busy?: { dates: string[] | null };
  now?: () => Date;
};
type DraftRef = {
  id: number;
  candidate_id: number;
  dir: string;
  wp_post_id: number | null;
  wp_url?: string | null;
  wp_status?: string | null;
  wp_seen?: string | null;
};
type Outcome = Published | { blocked: string[] } | { held: string } | { edited: string };

/**
 * Публикация черновика. Пост, который человек удалил в WP, конвейер не пересоздаёт: удаление —
 * решение автора (18.11 spark #9209 — дубль темы #9212, прогон каждый раз падал на updateEntry 404).
 * Тема уходит в rejected с причиной, черновик на диске остаётся.
 */
export async function publishDraft(
  deps: PublishDeps,
  draft: DraftRef,
  slug: string,
): Promise<Outcome | { gone: string }> {
  try {
    return await publishOnce(deps, draft, slug);
  } catch (err) {
    if (!draft.wp_post_id || !postGone(err)) throw err;
    const reason = `пост WP ${draft.wp_post_id} удалён вручную, тема снята`;
    deps.db.prepare("UPDATE drafts SET wp_status = 'deleted' WHERE id = ?").run(draft.id);
    deps.db
      .prepare("UPDATE candidates SET status = 'rejected', score_reason = ? WHERE id = ?")
      .run(reason, draft.candidate_id);
    return { gone: reason };
  }
}

/**
 * Отпечатки постов, записанных до их появления. Сначала, без сети, в базу уходит отметка о тексте с диска:
 * он тот же, что ушёл в WP. После `sat rework` сверять было бы не с чем, и переделка выглядела бы правкой
 * автора, даже если WP в этот запуск не ответил. Потом отметку сменяет полный отпечаток поста; сбой WP
 * оставляет её до следующего запуска. Пост, который с отметкой не сходится, правил человек.
 * Без адреса (`wp_url`) пост из `sat adopt`, куда конвейер ещё не писал: его текст заменит первая запись.
 */
export async function rememberOld(
  db: Db,
  cfg: SiteConfig,
  snapshot: PublishDeps["snapshot"],
): Promise<void> {
  const rows = db
    .prepare(
      `SELECT id, dir, wp_post_id, wp_status, wp_seen FROM drafts
       WHERE (wp_seen IS NULL OR wp_seen LIKE 'pending::%') AND wp_post_id IS NOT NULL AND wp_url IS NOT NULL
         AND wp_status IS NOT NULL AND wp_status NOT IN ('publish', 'deleted')`,
    )
    .all() as {
    id: number;
    dir: string;
    wp_post_id: number;
    wp_status: string;
    wp_seen: string | null;
  }[];
  const write = db.prepare("UPDATE drafts SET wp_seen = ? WHERE id = ?");
  for (const r of rows) {
    try {
      r.wp_seen ??= diskMark(cfg, r.dir);
      if (!r.wp_seen) continue;
      write.run(r.wp_seen, r.id);
      const post = await snapshot(r.wp_post_id);
      if (post.status !== "trash" && isOurs(post, r.wp_seen)) write.run(fingerprint(post), r.id);
    } catch (err) {
      console.error(`отпечаток поста WP ${r.wp_post_id}: ${(err as Error).message.split("\n")[0]}`);
    }
  }
}

/** Отметка о черновике на диске, каким он ушёл в WP; null — файлов нет. */
function diskMark(cfg: SiteConfig, dir: string): string | null {
  const slug = basename(dir);
  const paths = draftPaths(dir, slug);
  if (!existsSync(paths.html) || !existsSync(paths.meta)) return null;
  const meta = readFileSync(paths.meta, "utf8");
  const html = normalizeArticle(readFileSync(paths.html, "utf8"), leadTermsOf(meta));
  return pendingMark(null, courseLinks(html, cfg, slug).html, titleOf(meta, slug));
}

/** Пометка нового поста: по ней свой черновик узнаётся, если ответ WP на создание потерялся. */
export function postMark(candidateId: number): string {
  return `<!-- sat:${candidateId} -->`;
}

/**
 * Черновик, созданный прошлым тактом, о котором база не узнала (таймаут ответа, падение процесса). Ищем по
 * пометке, а не по slug: занятый slug WordPress молча меняет на slug-2, а занявшая его запись потом могла уйти.
 */
export async function markedDraft(
  baseUrl: string,
  creds: WpCredentials,
  candidateId: number,
  doFetch: typeof fetch = fetch,
): Promise<Published | null> {
  for (let page = 1; ; page++) {
    const q = `status=draft&context=edit&search=${encodeURIComponent(`sat:${candidateId}`)}&per_page=100&page=${page}&_fields=id,link,status,content`;
    const res = await wpRest(baseUrl, creds, "GET", `?${q}`, doFetch);
    const text = await res.text();
    if (!res.ok) throw new WpError("поиск потерянного черновика", res.status, text);
    const rows = JSON.parse(text) as (Published & { content?: { raw?: string } })[];
    // Поиск WordPress неточный: sat:5 находит и sat:51.
    const own = rows.find((r) => r.content?.raw?.includes(postMark(candidateId)));
    if (own) return { id: own.id, link: own.link, status: own.status };
    if (rows.length < 100 || page >= Number(res.headers.get("x-wp-totalpages") ?? 1)) return null;
  }
}

async function publishOnce(deps: PublishDeps, draft: DraftRef, slug: string): Promise<Outcome> {
  const { db, cfg, wp, creds } = deps;
  const blocked = deps.styleFailures(draft.dir, slug);
  if (blocked.length) return { blocked };
  const paths = draftPaths(draft.dir, slug);
  const gatesFile = join(paths.work, "gates.json");
  const report = existsSync(gatesFile)
    ? (JSON.parse(readFileSync(gatesFile, "utf8")) as GatesReport)
    : null;
  // В WP только версия, прошедшая проверки (ADR 0004): провал остаётся на диске, пост в WP —
  // прежний или никакого.
  if (!report?.ok) {
    const failed = report
      ? Object.keys(report.checks).filter((k) => !report.checks[k].ok)
      : ["проверки не запускались"];
    return { held: `проверки не пройдены (${failed.join(", ")}): в WP не уходит` };
  }
  // Уже созданные черновики (ToDo 102) получают новую кнопку при следующей публикации.
  const raw = readFileSync(paths.html, "utf8");
  const meta = readFileSync(paths.meta, "utf8");
  let html = normalizeArticle(raw, leadTermsOf(meta));
  if (html !== raw) writeFileSync(paths.html, html);

  const title = titleOf(meta, slug);
  const save = (p: Published) =>
    db
      .prepare("UPDATE drafts SET wp_post_id = ?, wp_url = ?, wp_status = ? WHERE id = ?")
      .run(p.id, p.link, p.status, draft.id);
  const see = (mark: string) =>
    db.prepare("UPDATE drafts SET wp_seen = ? WHERE id = ?").run(mark, draft.id);
  const lost = draft.wp_post_id ? null : await deps.findLost(draft.candidate_id);
  // Найденный — в базу до обновления: оно стирает пометку, и второй потерянный ответ снова дал бы дубль.
  if (lost) save(lost);
  const postId = draft.wp_post_id ?? lost?.id ?? null;
  // Сверка до загрузки картинок: пост с правками автора не получает ничего.
  let before: string | null = null;
  let now: string | null = null;
  if (postId) {
    const post = await deps.snapshot(postId);
    // Из корзины пост не выйдет, поэтому не обновляем его там и по --force.
    if (post.status === "trash")
      return { edited: "пост в корзине WP, вернуть тему: sat rework <id> --force" };
    // Первая запись в пост из sat adopt заменяет старый текст, для этого его и привязали. Адрес поста
    // пишет только публикация: он есть — запись уже была.
    const firstAdopted =
      !draft.wp_seen && !draft.wp_url && adoptedPost(db, draft.candidate_id) === postId;
    const edited =
      deps.overwrite || firstAdopted
        ? null
        : authorEdit(post, draft.wp_seen ?? null, draft.wp_status ?? null, {
            title,
            html: gateNote(report) + courseLinks(html, cfg, slug).html,
          });
    if (edited) return { edited: `${edited}, конвейер его не обновляет` };
    before = fingerprint(post);
    now = post.status;
  }

  const { preview, schemes } = parseVisuals(meta);
  // Загруженное помним: повторная публикация не плодит копии картинок в медиатеке.
  const mediaFile = join(paths.work, "media.json");
  const uploaded: Record<string, { id: number; url: string }> = existsSync(mediaFile)
    ? JSON.parse(readFileSync(mediaFile, "utf8"))
    : {};
  let featured: number | undefined;
  for (const img of [...schemes, ...(preview ? [preview] : [])]) {
    const file = join(draft.dir, img.file);
    if (!uploaded[img.file]) {
      if (!existsSync(file)) continue; // картинки нет — плейсхолдер остаётся, в расписание не ставим
      const media = await wp.uploadMedia(
        { filePath: file, filename: img.file, altText: img.alt },
        creds,
      );
      uploaded[img.file] = { id: media.id, url: media.sourceUrl };
      writeFileSync(mediaFile, JSON.stringify(uploaded, null, 1));
    }
    html = html.split(`src="TODO_IMAGE/${img.file}"`).join(`src="${uploaded[img.file].url}"`);
    if (preview && img.file === preview.file) featured = uploaded[img.file].id;
  }
  const content = gateNote(report) + courseLinks(html, cfg, slug).html;
  const unfinished = content.includes('src="TODO_IMAGE/');
  if (unfinished && (now === "future" || now === "publish"))
    return { held: "схема не нарисована, а пост уже в расписании или вышел: не обновляем" };
  const seo = seoOf(meta);
  // Без mu-плагина WordPress молча выбрасывает поля Yoast: проверяем схему REST до записи (ToDo 99).
  let seoMeta: Record<string, string> | undefined;
  if (cfg.publish.seoMeta) {
    const keys = new Set(await wp.restMetaKeys());
    const missing = YOAST_KEYS.filter((k) => !keys.has(k));
    if (missing.length)
      throw new Error(
        `publish.seoMeta включён, но REST сайта не принимает ${missing.join(", ")}: нет mu-плагина bds-rest-seo-meta (RUNBOOK §6)`,
      );
    seoMeta = yoastMeta(seo, cfg.publish.categories);
  }
  const tags =
    cfg.publish.tags && seo.keywords.length ? await wp.ensureTags(seo.keywords, creds) : undefined;
  see(pendingMark(before, content));
  // Обложка отдельным запросом и раньше остального: Yoast пересчитывает og:image при сохранении записи,
  // а WP REST в одном запросе сначала сохраняет запись и только потом ставит обложку. Смену
  // _thumbnail_id Yoast не отслеживает, поэтому в og:image оставалась первая картинка текста
  // (19.12, spark #9289: схема 1 вместо превью после повторной публикации с картинками).
  if (postId && featured !== undefined)
    // contentHtml обязателен в toolkit; тот же текст уйдёт вторым запросом, лишней ревизии WP не создаёт
    await wp.updateEntry(postId, { contentHtml: content, featuredMedia: featured }, creds);
  const entry = postId
    ? await wp.updateEntry(
        postId,
        // Главная рубрика выбирается только из categories записи, а их обновление не шлёт: без пары
        // Yoast её молча игнорирует (wp/mu-plugins/bds-rest-seo-meta.php). Ставится при создании.
        {
          title,
          contentHtml: content,
          featuredMedia: featured,
          tags,
          meta: withoutPrimary(seoMeta),
        },
        creds,
      )
    : await wp.createEntry(
        {
          title,
          slug,
          contentHtml: `${content}\n${postMark(draft.candidate_id)}\n`,
          categories: cfg.publish.categories,
          tags,
          featuredMedia: featured,
          status: "draft",
          meta: seoMeta,
        },
        creds,
      );
  // Номер поста — в базу сразу, до расписания: иначе сбой расписания каждым тактом плодил новый пост.
  save(entry);
  see(fingerprint(await deps.snapshot(entry.id)));
  // Схема не нарисовалась — запись ждёт её черновиком: по расписанию она вышла бы с битой картинкой.
  if (unfinished) return entry;
  const saved = await schedule(deps, entry, report);
  save(saved);
  return saved;
}

/**
 * В расписание идёт только черновик WP, прошедший все проверки. Пост в другом статусе (future,
 * publish, pending, private) не трогаем: его поставил конвейер раньше или человек руками.
 */
async function schedule(
  deps: PublishDeps,
  entry: Published,
  report: GatesReport | null,
): Promise<Published> {
  const { cfg, wp, creds } = deps;
  if (cfg.publish.status !== "future" || !report?.ok || entry.status !== "draft") return entry;
  const now = deps.now?.() ?? new Date();
  const busy = (deps.busy ??= { dates: null });
  busy.dates ??= await wp.entryDates(
    new Date(now.getTime() - 14 * 86400_000).toISOString().slice(0, 19),
    creds,
  );
  const dateGmt = pickSlot(busy.dates, cfg.publish.lane ?? 0, now);
  const out = await wp.publishEntry(entry.id, creds, { dateGmt });
  busy.dates.push(dateGmt);
  return { id: out.id, link: out.link, status: out.status };
}

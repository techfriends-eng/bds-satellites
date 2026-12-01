import type { Course, SiteConfig } from "../config/site.ts";

/**
 * Ссылки на курсы. Курсы спутников — страницы bigdataschool.ru (решение автора 2026-12-01): свои страницы
 * курсов спутников устарели (kafka-school.ru/courses/kafka-integration-developer/ — набор с 2021 года, в
 * расписании нет). Старый адрес курса спутника заменяется курсом BDS по `courses[].replaces` конфига сайта,
 * UTM ставится на каждую ссылку на курс BDS: источник — домен спутника, кампания — slug поста.
 */
export const COURSE_HOST = "bigdataschool.ru";
export const UTM_MEDIUM = "satellite";

const esc = (s: string) => s.replace(/\./g, "\\.");
const unesc = (s: string) => s.replace(/&amp;|&#0?38;/g, "&");

/** Путь курса в виде `/courses/x/`: без query, якоря и с одним слэшем на конце. Относительный — от `base`. */
export function coursePath(url: string, base = `https://${COURSE_HOST}`): string {
  return new URL(unesc(url), base).pathname.replace(/\/+$/, "") + "/";
}

export function courseUtm(url: string, domain: string, slug: string): string {
  const q = new URLSearchParams({
    utm_source: domain,
    utm_medium: UTM_MEDIUM,
    utm_campaign: slug,
  });
  return `${url}?${q.toString().replace(/&/g, "&amp;")}`;
}

export type CourseLinks = {
  html: string;
  /** Заменённые ссылки: было → стало (без UTM). */
  replaced: { from: string; to: string }[];
  /** Курсы спутника, которых нет ни в `url`, ни в `replaces` конфига: ссылка осталась как была. */
  unknown: string[];
};

/**
 * Ссылки на курсы статьи: курс спутника → курс BDS по `replaces`, курс BDS → чистый https-адрес со слэшем,
 * затем UTM. Прежние query и якорь (в том числе utm_source=sat до 0.1.62) отбрасываются. Повторный вызов
 * на результате ничего не меняет.
 */
export function courseLinks(html: string, cfg: SiteConfig, slug: string): CourseLinks {
  const byOld = new Map<string, Course>();
  for (const c of cfg.courses) for (const p of c.replaces) byOld.set(p, c);
  const replaced: CourseLinks["replaced"] = [];
  const unknown: string[] = [];
  const re = new RegExp(
    `href="((?:https?://(?:www\\.)?(${esc(cfg.domain)}|${esc(COURSE_HOST)}))?/courses/[^"]*)"`,
    "g",
  );
  // Относительный `/courses/x/` (host не пойман) — курс самого спутника (spark 9220).
  const out = html.replace(re, (m, url: string, host: string | undefined) => {
    const path = coursePath(url, `https://${cfg.domain}`);
    let target: string;
    if (host === COURSE_HOST) target = `https://${COURSE_HOST}${path}`;
    else {
      const c = byOld.get(path);
      if (!c) {
        unknown.push(unesc(url));
        return m;
      }
      target = c.url;
      replaced.push({ from: unesc(url), to: target });
    }
    return `href="${courseUtm(target, cfg.domain, slug)}"`;
  });
  return { html: out, replaced, unknown };
}

/** Проверка черновика: курсы только из списка сайта (живые курсы BDS), а не архивные или выдуманные. */
export function coursesListed(html: string, cfg: SiteConfig): { ok: boolean; detail: string } {
  const listed = new Set(cfg.courses.map((c) => coursePath(c.url)));
  const base = `https://${cfg.domain}`;
  const found = [...html.matchAll(/href="((?:https?:\/\/[^"]*)?\/courses\/[^"]*)"/g)].map((m) =>
    unesc(m[1]),
  );
  const bad = found.filter(
    (u) =>
      new URL(u, base).hostname.replace(/^www\./, "") !== COURSE_HOST || !listed.has(coursePath(u)),
  );
  return {
    ok: found.length > 0 && bad.length === 0,
    detail: bad.length
      ? `курс не из списка сайта: ${bad.join(", ")}`
      : found.length
        ? `курсов ${found.length}, все из списка`
        : "нет ссылки на курс",
  };
}

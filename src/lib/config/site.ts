import { LANES } from "../publish/slot.ts";
import { readFileSync } from "node:fs";
import { CLI_DEFAULTS, type CliOptions } from "../llm/claude-cli.ts";
import { parseModel } from "../llm/client.ts";
import { homedir } from "node:os";
import { parse } from "yaml";
import { parseBrand, type Brand } from "../brand/brand.ts";
import { weekStart } from "../schedule.ts";

/** Конфиг сайта-спутника: `config/site.yaml` в репо сайта (bds-sat-<site>). */

export const SOURCE_KINDS = ["blog", "release", "aggregator", "youtube"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export type Source = { id: string; kind: SourceKind; title: string; url: string; topical: boolean };
/**
 * Курс для CTA: страница bigdataschool.ru (решение автора 2026-12-01). replaces — старые пути курсов спутника
 * (`/courses/x/`), ссылки на них в черновиках и опубликованных постах меняются на url (`sat relink`).
 */
export type Course = { title: string; url: string; replaces: string[] };
/** Раздел официальной документации: версия задана адресом, pages — проверенные пути от base. */
export type DocSource = { title: string; base: string; pages: string[] };
export type DocsIndex = {
  products: { product: string; version: string }[];
  k: number;
  maxChars: number;
};

/**
 * site — спутник целиком (черновики, стенд, WP). offers — только предложения bigdataschool.ru (ADR 0005 п. 5):
 * сбор, предотбор, отбор, `sat.bds_offers`; без черновиков и WP. Конфиг `bds` — темы BDS без спутника.
 */
export const SITE_MODES = ["site", "offers"] as const;
export type SiteMode = (typeof SITE_MODES)[number];

export type SiteConfig = {
  siteId: string;
  mode: SiteMode;
  domain: string;
  /** Палитра схем и превью. null — только в режиме offers без блока brand: там нет ни схем, ни превью. */
  brand: Brand | null;
  topics: string[];
  courses: Course[];
  sources: Source[];
  docs: DocSource[];
  /** Индекс bds-docs-index (ADR 0002): продукты и версии стенда; null — не используется. */
  docsIndex: DocsIndex | null;
  collect: {
    timeoutMs: number;
    simhashMaxDistance: number;
    simhashMinWords: number;
    /** Паузы перед повторами упавших лент (5xx, 429, сеть); [] — без повторов. */
    retryDelaysMs: number[];
  };
  select: {
    maxAgeDays: number;
    keywords: string[];
    perRun: number;
    minRelevance: number;
    minDepth: number;
    maxFetches: number;
    /** ADR 0005: от этих оценок кандидат сначала предлагается bigdataschool.ru (sat.bds_offers). */
    bdsMinRelevance: number;
    bdsMinDepth: number;
    /** Новых предложений BDS за отбор; остальные ждут в очереди (статус bds_offer). */
    bdsPerRun: number;
  };
  llm: {
    /** Список моделей этапа с откатом по порядку (ADR 0002); в YAML можно строкой — список из одной. */
    models: Record<
      | "select"
      | "plan"
      | "write"
      | "fix"
      | "review"
      | "revise"
      | "align"
      | "facts"
      | "image"
      | "video",
      string[]
    >;
    reasoning: Partial<Record<string, Record<string, unknown>>>;
    maxCostPerRunUsd: number;
    /** Потолок недели сайта для тактов (ADR 0002 §3); по умолчанию равен потолку прогона. */
    maxCostPerWeekUsd: number;
    /**
     * Очередь на подписку: сколько черновиков может ждать stand/align/gates/revise, прежде чем draft
     * перестанет брать новые темы (они ждут в picked). 0 — без предела.
     */
    queueMax: number;
    /** Пороги подписки для `claude-cli:` (claude-cli.ts). */
    claudeCli: CliOptions;
    /**
     * A/B моделей черновика (ADR 0002 п. 2): тема получает вариант на первом вызове этапа из `stages`
     * и держит его до конца; у варианта свой список моделей с откатом. Нет секции — A/B выключен.
     */
    ab?: { stages: string[]; variants: Record<string, string[]> };
  };
  stand: { base: string; maxFixes: number; images: string[]; memoryLimitMb: number; pyRun: string };
  gates: {
    minWords: number;
    maxWords: number;
    maxShingleShare: number;
    maxRevisions: number;
    maxRevisionsTotal: number;
  };
  /**
   * tags — метки WP из Keywords метаданных. seoMeta — поля Yoast через REST: включать только после
   * установки mu-плагина wp/mu-plugins/bds-rest-seo-meta.php (RUNBOOK сайта), иначе публикация
   * остановится с ошибкой, а не запишет SEO мимо.
   */
  publish: {
    /** draft — только черновик; future — прошедшая проверки статья встаёт в расписание (ToDo 98). */
    status: "draft" | "future";
    /** Полоса минут сайта в расписании (publish/slot.ts), у каждого спутника своя. */
    lane: number | null;
    categories: number[];
    tags: boolean;
    seoMeta: boolean;
  };
  schedule: { day: string };
  bdsBase: string;
};

/** Пересказ видео YouTube по ссылке: OpenRouter передаёт её Gemini в Google AI Studio. */
export const DEFAULT_VIDEO_MODELS = ["google/gemini-2.5-flash"];

const YOUTUBE_FEED = "https://www.youtube.com/feeds/videos.xml?channel_id=";

type Raw = Record<string, unknown> & {
  site?: { id?: string; domain?: string };
  sources?: Record<string, unknown>[];
};

function section<T>(raw: Raw, key: string, defaults: T): T {
  return { ...defaults, ...((raw[key] as Partial<T> | undefined) ?? {}) };
}

function parseCollect(raw: Raw): SiteConfig["collect"] {
  const c = section(raw, "collect", {
    timeoutMs: 20_000,
    simhashMaxDistance: 6,
    simhashMinWords: 20,
    retryDelaysMs: [30_000, 90_000],
  });
  const d = c.retryDelaysMs as unknown;
  if (
    !Array.isArray(d) ||
    d.length > 5 ||
    !d.every((x) => Number.isInteger(x) && x >= 0 && x <= 600_000)
  )
    throw new Error("collect.retryDelaysMs: до 5 целых пауз 0–600000 мс");
  return c;
}

/** `~` в путях конфига раскрывается в дом пользователя сайта, который запускает конвейер. */
export function expandHome(path: string, home = homedir()): string {
  return path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
}

function parseDocs(raw: Raw): DocSource[] {
  return ((raw.docs as Partial<DocSource>[] | undefined) ?? []).map((d) => {
    const base = String(d.base);
    if (!d.title || !/^https?:\/\/[^/]+\/(.*\/)?$/.test(base))
      throw new Error(`docs: нужны title и base с «/» на конце (${base})`);
    return { title: d.title, base, pages: d.pages ?? [] };
  });
}

function parseDocsIndex(raw: Raw): DocsIndex | null {
  const d = raw.docs_index as
    | { products?: { product?: unknown; version?: unknown }[]; k?: number; max_chars?: number }
    | undefined;
  if (!d) return null;
  const products = (d.products ?? []).map((p, i) => {
    if (!p.product || !p.version)
      throw new Error(`docs_index.products[${i}]: нужны product и version`);
    return { product: String(p.product), version: String(p.version) };
  });
  if (!products.length) throw new Error("docs_index.products пуст");
  return { products, k: Number(d.k ?? 4), maxChars: Number(d.max_chars ?? 12_000) };
}

function parseSchedule(raw: Raw): SiteConfig["schedule"] {
  const schedule = section(raw, "schedule", { day: "mon" });
  weekStart(schedule.day); // неизвестный день — ошибка разбора, а не тихий сдвиг недели
  return schedule;
}

function parseLlm(raw: Raw): SiteConfig["llm"] {
  const llm = section(raw, "llm", {
    models: {} as Record<string, unknown>,
    reasoning: {},
    maxCostPerRunUsd: 2,
    maxCostPerWeekUsd: undefined as number | undefined,
    claudeCli: {} as Partial<CliOptions>,
  });
  const models: Record<string, string[]> = {};
  for (const [stage, v] of Object.entries(llm.models ?? {})) {
    const list = (Array.isArray(v) ? v : [v]).map(String).filter(Boolean);
    if (!list.length) throw new Error(`llm.models.${stage}: пустой список`);
    for (const m of list) {
      const spec = parseModel(m);
      if ((stage === "image" || stage === "video") && spec.provider !== "openrouter")
        throw new Error(`llm.models.${stage}: только OpenRouter (${m})`);
    }
    models[stage] = list;
  }
  // align (ADR 0003) без своей строки в конфиге идёт той же парой моделей и тем же effort, что revise.
  if (!models.align && models.revise) models.align = models.revise;
  // Лист фактов (ADR 0006) без своей строки — моделями проверки: это чтение вывода, а не письмо.
  if (!models.facts && models.review) models.facts = models.review;
  // Видео YouTube читает Gemini по ссылке: сам YouTube серверам в AWS субтитров не отдаёт (бот-проверка).
  if (!models.video) models.video = [...DEFAULT_VIDEO_MODELS];
  const reasoning: Partial<Record<string, Record<string, unknown>>> = { ...llm.reasoning };
  if (!reasoning.align && reasoning.revise) reasoning.align = reasoning.revise;
  if (!reasoning.facts && reasoning.review) reasoning.facts = reasoning.review;
  return {
    models: models as SiteConfig["llm"]["models"],
    reasoning,
    maxCostPerRunUsd: llm.maxCostPerRunUsd,
    maxCostPerWeekUsd: Number(llm.maxCostPerWeekUsd ?? llm.maxCostPerRunUsd),
    queueMax: queueMax((llm as Raw).queueMax),
    claudeCli: { ...CLI_DEFAULTS, ...llm.claudeCli },
    ...(raw.llm && (raw.llm as Raw).ab ? { ab: parseAb((raw.llm as Raw).ab as Raw) } : {}),
  };
}

const AB_STAGES = ["plan", "write", "fix"];

function parseAb(ab: Raw): NonNullable<SiteConfig["llm"]["ab"]> {
  const stages = ((ab.stages as unknown[]) ?? AB_STAGES).map(String);
  for (const s of stages)
    if (!AB_STAGES.includes(s))
      throw new Error(`llm.ab.stages: ${s}, можно ${AB_STAGES.join(", ")}`);
  const variants: Record<string, string[]> = {};
  for (const [name, v] of Object.entries((ab.variants as Raw) ?? {})) {
    const list = (Array.isArray(v) ? v : [v]).map(String).filter(Boolean);
    if (!list.length) throw new Error(`llm.ab.variants.${name}: пустой список`);
    list.forEach((m) => parseModel(m));
    variants[name] = list;
  }
  if (Object.keys(variants).length < 2)
    throw new Error("llm.ab.variants: нужно два варианта или больше");
  return { stages, variants };
}

const COURSE_PATH = /^\/courses\/[\w-]+\/$/;

/**
 * `courses[]`: title и url (https, со слэшем). Старая форма `path` (до 0.1.62) — путь от домена сайта: так
 * остаётся у конфига bds-offers, где домен и есть bigdataschool.ru.
 */
function parseCourses(raw: Raw, domain: string): Course[] {
  return ((raw.courses as Raw[] | undefined) ?? []).map((c) => {
    const title = String(c.title ?? "");
    const url = c.url ? String(c.url) : c.path ? `https://${domain}${c.path}` : "";
    if (!title || !/^https:\/\/[\w.-]+\/courses\/[\w-]+\/$/.test(url))
      throw new Error(
        `курс «${title}»: нужен url https://…/courses/<курс>/ со слэшем, а не ${url}`,
      );
    const replaces = ((c.replaces as unknown[]) ?? []).map(String);
    for (const r of replaces)
      if (!COURSE_PATH.test(r))
        throw new Error(`курс «${title}»: replaces ${r}, нужен /courses/<курс>/`);
    return { title, url, replaces };
  });
}

export function parseSiteConfig(text: string): SiteConfig {
  const raw = (parse(text) ?? {}) as Raw;
  if (!raw.site?.id || !raw.site.domain) throw new Error("site.id и site.domain обязательны");
  const mode = String(raw.mode ?? "site") as SiteMode;
  if (!SITE_MODES.includes(mode))
    throw new Error(`mode: ${mode}, нужен ${SITE_MODES.join(" или ")}`);
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const s of raw.sources ?? []) {
    const id = String(s.id);
    if (s.enabled === false) continue;
    if (!SOURCE_KINDS.includes(s.kind as SourceKind))
      throw new Error(`источник ${id}: kind ${s.kind}`);
    if (seen.has(id)) throw new Error(`источник ${id} повторяется`);
    seen.add(id);
    const url = s.kind === "youtube" ? `${YOUTUBE_FEED}${s.channel_id}` : String(s.url);
    sources.push({
      id,
      kind: s.kind as SourceKind,
      title: String(s.title ?? id),
      url,
      topical: s.topical === true,
    });
  }
  const select = section(raw, "select", {
    maxAgeDays: 365,
    keywords: [] as string[],
    perRun: 2,
    minRelevance: 7,
    minDepth: 6,
    maxFetches: 4,
    bdsMinRelevance: 8,
    bdsMinDepth: 6,
    bdsPerRun: 3,
  });
  // Пустой список ключей пропустил бы весь пул: это ошибка конфига, а не «без фильтра».
  if (select.keywords.length === 0) throw new Error("select.keywords пуст");
  const publish = section(raw, "publish", {
    status: "draft" as "draft" | "future",
    lane: null as number | null,
    categories: [] as number[],
    tags: true,
    seoMeta: false,
  });
  if (publish.status !== "draft" && publish.status !== "future")
    throw new Error(`publish.status: ${publish.status}, нужен draft или future`);
  if (
    publish.status === "future" &&
    !(Number.isInteger(publish.lane) && publish.lane! >= 0 && publish.lane! < LANES)
  )
    throw new Error(`publish.lane: при status future нужен 0..${LANES - 1}, у каждого сайта свой`);
  return {
    siteId: raw.site.id,
    mode,
    domain: raw.site.domain,
    brand: mode === "offers" && raw.brand === undefined ? null : parseBrand(raw.brand),
    topics: (raw.topics as string[] | undefined) ?? [],
    courses: parseCourses(raw, raw.site.domain),
    sources,
    docs: parseDocs(raw),
    docsIndex: parseDocsIndex(raw),
    collect: parseCollect(raw),
    select,
    llm: parseLlm(raw),
    stand: section(raw, "stand", {
      base: "/var/lib/bds-sat/runs",
      maxFixes: 2,
      images: [] as string[],
      memoryLimitMb: 6144,
      pyRun: "",
    }),
    gates: section(raw, "gates", {
      minWords: 1200,
      maxWords: 2600,
      maxShingleShare: 0.15,
      maxRevisions: 2,
      maxRevisionsTotal: 4,
    }),
    publish,
    schedule: parseSchedule(raw),
    bdsBase: String(
      (raw.bds as { base?: string } | undefined)?.base ?? "https://bigdataschool.ru",
    ).replace(/\/+$/, ""),
  };
}

export function loadSiteConfig(path: string): SiteConfig {
  return parseSiteConfig(readFileSync(path, "utf8"));
}

function queueMax(v: unknown): number {
  if (v === undefined || v === null) return 0;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`llm.queueMax: целое ≥ 0, а не ${String(v)}`);
  return n;
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { expandHome, parseSiteConfig } from "./site.ts";

const YAML = `
site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
courses:
  - {title: DEVKI, url: https://bigdataschool.ru/courses/apache-kafka-developers/, replaces: [/courses/kafka-integration-developer/]}
  - {title: OLD, path: /courses/old/}
sources:
  - {id: aiven, kind: blog, title: Aiven, url: "https://aiven.io/blog/feed.xml"}
  - {id: ws, kind: blog, topical: true, url: "https://ws/rss.xml"}
  - {id: yt, kind: youtube, channel_id: UC1, enabled: false}
  - {id: yt2, kind: youtube, channel_id: UC2}
select: {keywords: [kafka]}
`;

test("конфиг: источники, выключенные пропущены, youtube в ленту, умолчания", () => {
  const cfg = parseSiteConfig(YAML);
  assert.equal(cfg.siteId, "kafka");
  assert.deepEqual(
    cfg.sources.map((s) => [s.id, s.topical]),
    [
      ["aiven", false],
      ["ws", true],
      ["yt2", false],
    ],
  );
  assert.equal(cfg.sources[2].url, "https://www.youtube.com/feeds/videos.xml?channel_id=UC2");
  assert.equal(cfg.select.perRun, 2);
  assert.equal(cfg.publish.status, "draft");
  assert.equal(cfg.bdsBase, "https://bigdataschool.ru");
  assert.deepEqual(cfg.courses, [
    {
      title: "DEVKI",
      url: "https://bigdataschool.ru/courses/apache-kafka-developers/",
      replaces: ["/courses/kafka-integration-developer/"],
    },
    // Старая форма path — путь от домена сайта (так у bds-offers, где домен bigdataschool.ru).
    { title: "OLD", url: "https://kafka-school.ru/courses/old/", replaces: [] },
  ]);
});

test("конфиг: пустые ключи, повтор источника и неизвестный статус публикации — ошибка", () => {
  assert.throws(() => parseSiteConfig(YAML.replace("[kafka]", "[]")), /keywords/);
  assert.throws(() => parseSiteConfig(YAML.replace("id: ws,", "id: aiven,")), /повторяется/);
  assert.throws(() => parseSiteConfig(`${YAML}publish: {status: publish}\n`), /draft или future/);
});

test("brand: в режиме offers не нужен, в режиме site обязателен", () => {
  const noBrand = YAML.replace(/^brand: .*$/m, "");
  assert.equal(parseSiteConfig(`${noBrand}mode: offers\n`).brand, null);
  assert.throws(() => parseSiteConfig(noBrand));
  assert.notEqual(parseSiteConfig(`${YAML}mode: offers\n`).brand, null);
});

test("~ раскрывается в дом пользователя", () => {
  assert.equal(
    expandHome("~/.config/sat/x.env", "/home/bds-sat-kafka"),
    "/home/bds-sat-kafka/.config/sat/x.env",
  );
  assert.equal(expandHome("/etc/x.env", "/h"), "/etc/x.env");
});

test("документация: разделы из конфига, base обязан кончаться на /, без раздела — пустой список", () => {
  assert.deepEqual(parseSiteConfig(YAML).docs, []);
  const d = "docs:\n  - { title: Kafka, base: 'https://kafka.apache.org/43/', pages: [apis/] }\n";
  assert.deepEqual(parseSiteConfig(`${YAML}${d}`).docs, [
    { title: "Kafka", base: "https://kafka.apache.org/43/", pages: ["apis/"] },
  ]);
  assert.throws(() => parseSiteConfig(`${YAML}${d.replace("43/'", "43'")}`), /docs/);
});

test("docs_index: продукты и версии, значения по умолчанию, без секции — null", () => {
  assert.equal(parseSiteConfig(YAML).docsIndex, null);
  const cfg = parseSiteConfig(
    `${YAML}\ndocs_index:\n  products:\n    - { product: kafka, version: 4.3.2 }\n`,
  );
  assert.deepEqual(cfg.docsIndex, {
    products: [{ product: "kafka", version: "4.3.2" }],
    k: 4,
    maxChars: 12000,
  });
  assert.throws(
    () => parseSiteConfig(`${YAML}\ndocs_index:\n  products: []\n`),
    /docs_index.products пуст/,
  );
});

test("schedule.day: неизвестный день — ошибка разбора", () => {
  assert.throws(
    () =>
      parseSiteConfig(
        `site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\nschedule: {day: среда}\n`,
      ),
    /schedule\.day/,
  );
});

test("курсы: url без слэша и кривой replaces — ошибка конфига", () => {
  const base = "site: {id: k, domain: k.ru}\nmode: offers\nselect: {keywords: [k]}\n";
  assert.throws(
    () => parseSiteConfig(`${base}courses: [{title: A, url: https://bigdataschool.ru/courses/a}]`),
    /со слэшем/,
  );
  assert.throws(
    () =>
      parseSiteConfig(
        `${base}courses: [{title: A, url: https://bigdataschool.ru/courses/a/, replaces: [a]}]`,
      ),
    /replaces a/,
  );
});

test("collect.retryDelaysMs: умолчание, [] и отказ на плохих значениях", () => {
  assert.deepEqual(parseSiteConfig(YAML).collect.retryDelaysMs, [30_000, 90_000]);
  assert.deepEqual(
    parseSiteConfig(`${YAML}collect: {retryDelaysMs: []}\n`).collect.retryDelaysMs,
    [],
  );
  assert.deepEqual(
    parseSiteConfig(`${YAML}collect: {timeoutMs: 5000}\n`).collect.retryDelaysMs,
    [30_000, 90_000],
  );
  for (const bad of ["5000", "[-1]", "[1.5]", "[600001]", "[1, 2, 3, 4, 5, 6]", "[x]"])
    assert.throws(
      () => parseSiteConfig(`${YAML}collect: {retryDelaysMs: ${bad}}\n`),
      /retryDelaysMs/,
      bad,
    );
});

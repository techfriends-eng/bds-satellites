import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { openState } from "../store/db.ts";
import { courseLinks, coursesListed } from "./courses.ts";
import { relink } from "./relink.ts";

const cfg = parseSiteConfig(`
site: {id: kafka, domain: kafka-school.ru}
brand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
select: {keywords: [kafka]}
courses:
  - title: DEVKI
    url: https://bigdataschool.ru/courses/apache-kafka-developers/
    replaces: [/courses/apache-kafka-developers/, /courses/kafka-integration-developer/]
`);
const UTM = "?utm_source=kafka-school.ru&amp;utm_medium=satellite&amp;utm_campaign=s1";
const DEVKI = "https://bigdataschool.ru/courses/apache-kafka-developers/";

test("курс спутника → курс BDS по replaces, прежний UTM sat отброшен", () => {
  // transactional_outbox 27.11: устаревший курс спутника со старой меткой.
  const html =
    '<a href="https://kafka-school.ru/courses/kafka-integration-developer/?utm_source=sat&amp;utm_medium=article&amp;utm_campaign=s1">к</a>';
  const r = courseLinks(html, cfg, "s1");
  assert.equal(r.html, `<a href="${DEVKI}${UTM}">к</a>`);
  assert.deepEqual(r.replaced, [
    {
      from: "https://kafka-school.ru/courses/kafka-integration-developer/?utm_source=sat&utm_medium=article&utm_campaign=s1",
      to: DEVKI,
    },
  ]);
  assert.deepEqual(r.unknown, []);
});

test("курс BDS: https, слэш, UTM; повторный вызов ничего не меняет", () => {
  const html =
    '<a href="http://www.bigdataschool.ru/courses/apache-kafka-developers">к</a> <a href="https://kafka.apache.org/x">д</a>';
  const once = courseLinks(html, cfg, "s1").html;
  assert.equal(once, `<a href="${DEVKI}${UTM}">к</a> <a href="https://kafka.apache.org/x">д</a>`);
  assert.equal(courseLinks(once, cfg, "s1").html, once);
});

test("относительный /courses/ — курс спутника, меняется по replaces (spark 9220)", () => {
  const r = courseLinks('<a href="/courses/kafka-integration-developer/">к</a>', cfg, "s1");
  assert.equal(r.html, `<a href="${DEVKI}${UTM}">к</a>`);
  assert.equal(coursesListed('<a href="/courses/apache-kafka-developers/">к</a>', cfg).ok, false);
});

test("неизвестный курс спутника остаётся как был и попадает в отчёт", () => {
  const html = '<a href="https://kafka-school.ru/courses/unknown/">к</a>';
  const r = courseLinks(html, cfg, "s1");
  assert.equal(r.html, html);
  assert.deepEqual(r.unknown, ["https://kafka-school.ru/courses/unknown/"]);
});

test("проверка черновика: только курсы BDS из списка сайта", () => {
  assert.equal(coursesListed(`<a href="${DEVKI}">к</a>`, cfg).ok, true);
  assert.equal(
    coursesListed('<a href="https://bigdataschool.ru/courses/kfde/">к</a>', cfg).ok,
    false,
  );
  assert.equal(
    coursesListed('<a href="https://kafka-school.ru/courses/apache-kafka-developers/">к</a>', cfg)
      .ok,
    false,
  );
  assert.match(coursesListed("<p>без курса</p>", cfg).detail, /нет ссылки на курс/);
});

test("relink: посты конвейера, сухой прогон не пишет, --apply пишет только изменённые", async () => {
  const db = openState(":memory:");
  for (const [id, post] of [
    [1, 101],
    [2, 102],
    [3, 103],
  ]) {
    db.prepare(
      "INSERT INTO candidates (id, url_hash, url, source_id, kind, title, fetched_at, status) VALUES (?, ?, 'u', 'a', 'blog', 't', 'x', 'published')",
    ).run(id, `h${id}`);
    db.prepare(
      "INSERT INTO drafts (candidate_id, dir, created, wp_post_id) VALUES (?, 'd', 'x', ?)",
    ).run(id, post);
  }
  const bodies: Record<number, string> = {
    101: '<a href="https://kafka-school.ru/courses/kafka-integration-developer/">к</a>',
    102: `<a href="${DEVKI}${UTM.replace("s1", "p102")}">к</a>`,
    103: "<p>в корзине</p>",
  };
  const written: number[] = [];
  const deps = {
    db,
    cfg,
    entry: async (id: number) => ({ slug: `p${id}`, status: id === 103 ? "trash" : "publish" }),
    raw: async (id: number) => bodies[id],
    write: async (id: number, html: string) => {
      written.push(id);
      bodies[id] = html;
    },
  };
  const dry = await relink(deps, false);
  assert.deepEqual(
    dry.map((r) => [r.post, r.changed, r.written]),
    [[101, 1, undefined]],
  );
  assert.deepEqual(written, []);
  await relink(deps, true);
  assert.deepEqual(written, [101]);
  assert.ok(bodies[101].includes(`${DEVKI}?utm_source=kafka-school.ru`));
  assert.ok(bodies[101].includes("utm_campaign=p101"));
  assert.deepEqual(await relink(deps, true), []);
  // --post: пост аккаунта конвейера вне state.db.
  bodies[200] = '<a href="https://kafka-school.ru/courses/apache-kafka-developers/">к</a>';
  assert.deepEqual(
    (await relink(deps, true, [200, 101])).map((r) => r.post),
    [200],
  );
});

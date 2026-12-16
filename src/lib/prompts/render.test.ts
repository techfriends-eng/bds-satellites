import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { CACHE_BREAK } from "../llm/client.ts";
import { render } from "./render.ts";

const cfg = parseSiteConfig(
  "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\n",
);
const dir = join(import.meta.dirname, "__fixtures__");

test("промпт: подстановка, буквальные скобки, дополнение сайта, JSON в данных не портится", () => {
  const { system, user } = render([dir, join(dir, "site")], "t", cfg, {
    items: '[{"a": {"b": 1}}]',
  });
  assert.equal(
    system,
    'Сайт kafka-school.ru. Пример {"id": 1}.\n\nТолько про Kafka на kafka-school.ru.',
  );
  assert.equal(user, '[{"a": {"b": 1}}]');
});

test("промпт плана: адреса документации из конфига", () => {
  const root = join(import.meta.dirname, "..", "..", "..", "prompts");
  const withDocs = parseSiteConfig(
    "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\ndocs:\n  - { title: Kafka 4.3, base: 'https://kafka.apache.org/43/', pages: [apis/, security/] }\n  - { title: Ray, base: 'https://docs.ray.io/en/latest/' }\n",
  );
  const fields = { meta: "", source: "", sat_delta: "" };
  const { system } = render(root, "plan", withDocs, fields);
  assert.ok(
    system.includes(
      "- Kafka 4.3: https://kafka.apache.org/43/apis/, https://kafka.apache.org/43/security/\n- Ray: https://docs.ray.io/en/latest/",
    ),
  );
  assert.ok(render(root, "plan", cfg, fields).system.includes("(не заданы)"));
});

test("review и revise: system и начало user одинаковы у разных тем сайта (общий кэш промпта)", () => {
  const root = join(import.meta.dirname, "..", "..", "..", "prompts");
  const site = { style_guide: "SG", content_rules: "CR", sat_delta: "SD", sat_top: "TOP" };
  const topic = (n: string, use: string) => ({
    ...site,
    docs: `docs-${n}`,
    facts: `facts-${n}`,
    draft: `draft-${n}`,
    lint: `lint-${n}`,
    issues: `issues-${n}`,
    source: `source-${n}`,
    source_url: `https://example.com/${n}`,
    source_use: use,
    article: `article-${n}`,
    meta_md: `meta-${n}`,
  });
  for (const name of ["review", "revise"]) {
    const a = render(root, name, cfg, topic("a", "facts"));
    const b = render(root, name, cfg, topic("b", "idea"));
    assert.equal(a.system, b.system, `${name}: в system попало поле темы`);
    assert.doesNotMatch(a.system, /\{\w+\}/, `${name}: в system осталось незаполненное поле`);
    const [headA, topicA, tailA] = a.user.split(CACHE_BREAK);
    const [headB] = b.user.split(CACHE_BREAK);
    assert.equal(a.user.split(CACHE_BREAK).length, 3, `${name}: нужны две границы кэша`);
    assert.ok(headA.trim() && headA === headB, `${name}: общая часть user зависит от темы`);
    assert.ok(topicA.includes("facts-a") && topicA.includes("docs-a"));
    assert.ok(tailA.includes(name === "review" ? "draft-a" : "article-a"));
  }
  assert.ok(render(root, "revise", cfg, topic("b", "idea")).user.includes("Режим исходника: idea"));
});

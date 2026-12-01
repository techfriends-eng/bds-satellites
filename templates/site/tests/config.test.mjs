// Конфиг сайта разбирается пакетом и согласован с сайтом: домен, курсы, источники, модели.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const raw = parse(readFileSync(new URL("../config/site.yaml", import.meta.url), "utf8"));

test("сайт и домен заданы", () => {
  assert.equal(raw.site.id, "__SITE__");
  assert.equal(raw.site.domain, "__DOMAIN__");
});

test("курсы — страницы bigdataschool.ru со слэшем, replaces — пути /courses/<курс>/ (решение автора 2026-12-01)", () => {
  for (const c of raw.courses ?? []) {
    assert.match(c.url, /^https:\/\/bigdataschool\.ru\/courses\/[\w-]+\/$/, c.title);
    for (const r of c.replaces ?? []) assert.match(r, /^\/courses\/[\w-]+\/$/, c.title);
  }
});

test("источники: уникальные id, URL https, у youtube — channel_id", () => {
  const ids = new Set();
  for (const s of raw.sources ?? []) {
    assert.ok(!ids.has(s.id), `повтор ${s.id}`);
    ids.add(s.id);
    if (s.kind === "youtube") assert.ok(s.channel_id, s.id);
    else assert.match(s.url, /^https:\/\//, s.id);
  }
});

test("модели заданы для всех этапов, публикация только черновиком", () => {
  for (const stage of ["select", "plan", "write", "fix", "review", "revise", "image"]) {
    assert.ok(raw.llm.models[stage], stage);
  }
  assert.equal(raw.publish.status, "draft");
});

// Полная проверка (контраст, близость к палитре BDS) — sat sync --check-config в гейте и brand-check в selfcheck.
test("brand заполнен, цвета #RRGGBB, палитры bigdataschool.ru нет", () => {
  const bds = ["#294A70", "#FFAB1F", "#F5F7FA"];
  assert.ok(raw.brand, "brand обязателен: предложение даёт sat brand-suggest, подтверждает автор");
  for (const key of ["primary", "accent", "background", "text"]) {
    assert.match(raw.brand[key], /^#[0-9a-fA-F]{6}$/, key);
    assert.ok(!bds.includes(raw.brand[key].toUpperCase()), key);
  }
});

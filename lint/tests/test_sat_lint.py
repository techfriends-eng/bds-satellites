"""Эталоны линтера профиля sat (handbook standards/06: линтер-тест с эталонными входами и выходами)."""
import re
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

LINT = Path(__file__).resolve().parents[1] / "sat_lint.py"
SLUG = "kafka_quorum_loss"
DOMAIN = "kafka-school.ru"

PARA = ("<p>Контроллеры KRaft реплицируют журнал метаданных, и потеря большинства останавливает запись "
        "новых метаданных, хотя чтение данных брокерами какое-то время продолжается без изменений.</p>")

META = f"""# Метаданные статьи Потеря кворума KRaft

- **Термин:** KRaft
- **Заголовок статьи:** Потеря кворума контроллеров KRaft
- **Главные термины:** KRaft
- **Slug:** {SLUG}

## Часть 2. Визуализации

### Превью-картинка

- **Имя файла:** `{SLUG}_preview.jpg`
- **ALT:** Схема кворума контроллеров KRaft на стенде из трёх узлов

### Схема 1. Кворум

- **Имя файла:** `{SLUG}_scheme1.jpg`
- **ALT:** Три контроллера KRaft и брокер-наблюдатель

```mermaid
flowchart LR
  a --> b
```

## SEO

- **Title:** Потеря кворума KRaft на практике
- **Description:** Как восстановить кластер Kafka после потери кворума контроллеров KRaft.
- **Keywords:** KRaft, Apache Kafka, кворум контроллеров
"""


def good_html() -> str:
    body = "\n".join([PARA] * 70)
    return "\n".join([
        "<p><strong>KRaft</strong> хранит метаданные кластера в кворуме контроллеров, и разбор ниже показывает, что ломается без большинства.</p>",
        "&nbsp;",
        "<h2>Что хранится в кворуме</h2>",
        body,
        '<p>Подробности описаны в <a href="https://kafka.apache.org/documentation/">документации Apache Kafka</a>.</p>',
        f'<img class="aligncenter size-full" src="TODO_IMAGE/{SLUG}_scheme1.jpg" alt="Три контроллера KRaft и брокер-наблюдатель" />',
        "&nbsp;",
        "<h2>Сравнение режимов</h2>",
        "<table><thead><tr><th>Режим</th><th>Кворум</th></tr></thead><tbody><tr><td>KRaft</td><td>большинство</td></tr></tbody></table>",
        "&nbsp;",
        "<h2>Практика на стенде</h2>",
        '<pre class="EnlighterJSRAW" data-enlighter-language="bash"># Kafka 4.3.2, стенд progon\ndocker compose up -d</pre>',
        "<!-- output run.sh -->",
        '<pre class="EnlighterJSRAW" data-enlighter-language="generic">Container started</pre>',
        f'<p>Разобрать кворум на практике помогает курс <a href="https://bigdataschool.ru/courses/apache-kafka-administrator-course/">Администрирование кластера Kafka</a>.</p>',
        "&nbsp;",
        "<h2>Референсные ссылки</h2>",
        "<ul><li><a href=\"https://aiven.io/blog/kafka-never-lose-quorum\">Never lose quorum</a></li>"
        "<li><a href=\"https://kafka.apache.org/documentation/\">Kafka documentation</a></li>"
        "<li><a href=\"https://cwiki.apache.org/confluence/display/KAFKA/KIP-853\">KIP-853</a></li></ul>",
    ])


def run(html: str, meta: str = META) -> dict:
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / f"{SLUG}.html").write_text(html, encoding="utf-8")
        (Path(d) / f"{SLUG}_meta.md").write_text(meta, encoding="utf-8")
        out = subprocess.run([sys.executable, str(LINT), SLUG, "--profile", "sat", "--dir", d,
                              "--domain", DOMAIN, "--key", "KRaft", "--json"],
                             capture_output=True, text=True, check=False)
        return json.loads(out.stdout)


class SatLint(unittest.TestCase):
    def test_reference_article_passes(self) -> None:
        res = run(good_html())
        self.assertEqual(res["failed_items"], [])

    def test_defects_from_review_fail(self) -> None:
        bad = (good_html()
               .replace("<h2>Сравнение режимов</h2>", "<h2>Разбор: сравнение режимов</h2>")
               .replace("журнал метаданных", "журнал <code>журнал __cluster_metadata</code> — метаданных", 1)
               .replace("&nbsp;\n<h2>Практика", "&nbsp;\n[cbanner code=KAFKA]\n\n&nbsp;\n<h2>Практика"))
        failed = set(run(bad)["failed_items"])
        self.assertTrue({"Двоеточия в заголовках", "Тег code", "Длинное тире",
                         "Баннеры cbanner отсутствуют"} <= failed, failed)

    def test_preparation_phrases_fail(self) -> None:
        for phrase in ("Мы не смогли прочитать оригинал.", "Сайт вернул ошибка 403 роботу.",
                       "При подготовке статьи ничего не нашлось.", "Сверяйте цифры с оригиналом.",
                       "Страница документации недоступна.", "Статью не удалось полностью прочитать.",
                       # дословно из черновика #9239: Хабр при этом был прочитан
                       "При подготовке статьи мы не смогли прочитать страницу поста целиком.",
                       "Всё, что не проверено нами, сверяйте с оригиналом."):
            with self.subTest(phrase):
                bad = good_html().replace("</p>", f" {phrase}</p>", 1)
                self.assertIn("Подготовка статьи в тексте", run(bad)["failed_items"])

    def test_body_colon_limit_is_zero(self) -> None:
        res = run(good_html().replace("</p>", " Итог такой: кворум потерян.</p>", 1))
        self.assertIn("Двоеточия в теле статьи", res["failed_items"])
        self.assertTrue(any("Итог такой" in s for s in res["style_failed"]), res["style_failed"])

    def test_service_colons_are_allowed(self) -> None:
        html = good_html().replace(
            "</p>", " Модель qwen2.5vl:7b отвечает за 12:30. Режимы такие:</p><ul><li>один</li><li>два</li></ul>", 1)
        self.assertEqual(run(html)["failed_items"], [])

    def test_link_text_and_code_colons_are_allowed(self) -> None:
        # Черновики kafka 659 и 699 (18.11): название курса и источника в ссылке, параметры SQL в тексте.
        html = good_html().replace(
            "</p>",
            ' Разбираем на курсе <a href="https://bigdataschool.ru/courses/x/">DEVKI: Apache Kafka</a>.'
            ' Источник <a href="https://dev.to/x">Kafka consumers in production: ordering</a> полезен.'
            " Агрегат вида UPDATE t SET a = a + :amount WHERE id = :id держит строку.</p>", 1)
        self.assertEqual(run(html)["failed_items"], [])
        # Двоеточие в прозе рядом со ссылкой по-прежнему считается.
        bad = good_html().replace("</p>", ' Итог такой: <a href="https://x/">курс</a>.</p>', 1)
        self.assertIn("Двоеточия в теле статьи", run(bad)["failed_items"])

    def test_course_only_on_bigdataschool(self) -> None:
        # Курсы спутников устарели (kafka-integration-developer с 2021): CTA ведёт на bigdataschool.ru (2026-12-01).
        old = good_html().replace("https://bigdataschool.ru/courses/", f"https://{DOMAIN}/courses/")
        res = run(old)
        self.assertIn("Курсы только на bigdataschool.ru", res["failed_items"])
        self.assertIn("Текстовая ссылка на курс (A7)", res["failed_items"])
        no_slash = good_html().replace("apache-kafka-administrator-course/", "apache-kafka-administrator-course")
        self.assertIn("Внутренние URL со слэшем", run(no_slash)["failed_items"])

    def test_post_title_is_checked(self) -> None:
        for title in ("Потеря кворума: разбор", "Потеря кворума — разбор", "Потеря кворума – разбор",
                      "Потеря кворума &mdash; разбор"):
            with self.subTest(title):
                meta = META.replace("Потеря кворума контроллеров KRaft", title)
                self.assertIn("Заголовок статьи без двоеточия и тире", run(good_html(), meta)["failed_items"])
        no_title = META.replace("- **Заголовок статьи:** Потеря кворума контроллеров KRaft\n", "")
        self.assertIn("Заголовок статьи без двоеточия и тире", run(good_html(), no_title)["failed_items"])

    def test_seo_title_is_checked(self) -> None:
        meta = META.replace("Потеря кворума KRaft на практике", "KRaft: потеря кворума")
        self.assertIn("SEO Title без двоеточия и тире", run(good_html(), meta)["failed_items"])

    def test_seo_description_and_keywords_are_checked(self) -> None:
        self.assertNotIn("SEO Description до 160 символов", run(good_html())["failed_items"])
        long = re.sub(r"(\*\*Description:\*\*).*", lambda m: m.group(1) + " " + "д" * 161, META)
        self.assertIn("SEO Description до 160 символов", run(good_html(), long)["failed_items"])
        no_keys = re.sub(r"- \*\*Keywords:\*\*.*\n", "", META)
        self.assertIn("SEO Keywords в метаданных", run(good_html(), no_keys)["failed_items"])

    def test_disguised_dashes_fail(self) -> None:
        for dash in ("&mdash;", "&#8212;", " – "):
            with self.subTest(dash):
                html = good_html().replace("</p>", f" кворум {dash} это большинство.</p>", 1)
                self.assertIn("Длинное тире", run(html)["failed_items"])

    def test_number_ranges_keep_en_dash(self) -> None:
        html = good_html().replace("</p>", " Нужно 3–5 узлов.</p>", 1)
        self.assertEqual(run(html)["failed_items"], [])

    def test_only_style_items_block_publish(self) -> None:
        self.assertEqual(run(good_html())["style_failed"], [])
        short = run(good_html().replace("\n".join([PARA] * 70), PARA))  # объём не стиль
        self.assertNotEqual(short["failed_items"], [])
        self.assertEqual(short["style_failed"], [])

    def test_stand_results_are_allowed(self) -> None:
        html = good_html().replace(
            "</p>", " Прогон этого не доказал, брокер ответил только на чтение.</p>", 1)
        self.assertEqual(run(html)["failed_items"], [])


class ContentRules(unittest.TestCase):
    """bds-content content-rules R1, R2, R5 (перенесены из wiki_lint.py)."""

    def test_r1_colon_in_description_fails(self) -> None:
        meta = META.replace("- **Description:** Как восстановить", "- **Description:** Кворум: как восстановить")
        self.assertIn("R1 без двоеточия в SEO Title и Description", run(good_html(), meta)["failed_items"])

    def test_r2_term_not_bold_fails(self) -> None:
        html = good_html().replace("<strong>KRaft</strong> хранит", "KRaft хранит")
        self.assertIn("R2 главные термины в лиде жирным один раз", run(html)["failed_items"])

    def test_r2_no_terms_line_fails(self) -> None:
        meta = META.replace("- **Главные термины:** KRaft\n", "")
        self.assertIn("R2 строка «Главные термины» в метаданных", run(good_html(), meta)["failed_items"])

    def test_r5_vertical_mermaid_fails(self) -> None:
        meta = META.replace("flowchart LR", "flowchart TD")
        self.assertIn("R5 Mermaid не вертикальный", run(good_html(), meta)["failed_items"])

    def test_solution_summary_has_marker(self) -> None:
        task = ("<p>Задание. Остановите два контроллера из трёх и проверьте запись.</p>\n"
                "<details><summary>{}</summary><p>Запись остановится, чтение продолжится.</p></details>")
        good = good_html().replace("<h2>Референсные", task.format(
            "<strong>▶ Решение</strong> (нажмите, чтобы открыть)") + "\n&nbsp;\n<h2>Референсные")
        self.assertNotIn("Кнопка «Решение» в заданиях", run(good)["failed_items"])
        bad = good.replace("<summary><strong>▶ Решение</strong> (нажмите, чтобы открыть)</summary>",
                           "<summary>Решение</summary>")
        self.assertIn("Кнопка «Решение» в заданиях", run(bad)["failed_items"])

    def test_table_compact(self) -> None:
        self.assertNotIn("Таблицы компактные", run(good_html())["failed_items"])
        wide = good_html().replace("<table><thead><tr>", "<table><thead><tr>" + "<th>x</th>" * 5, 1)
        self.assertIn("Таблицы компактные", run(wide)["failed_items"])
        long_cell = good_html().replace("<tbody><tr><td>", "<tbody><tr><td>" + "слово " * 20, 1)
        self.assertIn("Таблицы компактные", run(long_cell)["failed_items"])

    def test_code_only_around_identifier(self) -> None:
        good = good_html().replace("журнал метаданных",
                                   "журнал <code>__cluster_metadata</code> и <code>Sort<wbr>Merge<wbr>Join</code>", 1)
        self.assertNotIn("Тег code", run(good)["failed_items"])
        for inner in ("два слова", "журнал", "a<b>x</b>"):
            bad = good_html().replace("журнал метаданных", f"журнал <code>{inner}</code>", 1)
            self.assertIn("Тег code", run(bad)["failed_items"], inner)
        attr = good_html().replace("журнал метаданных", '<code class="x">spark.sql.shuffle</code>', 1)
        self.assertIn("Тег code", run(attr)["failed_items"])


if __name__ == "__main__":
    unittest.main()

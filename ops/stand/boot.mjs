// Запуск раннера, который приехал вместе с запросом (src/lib/remote/remote.ts, envelope). Зовёт ops/sat-stand.sh от
// пользователя стенда: чужого кода здесь не больше, чем в самой статье, и прав у него столько же.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const PROTOCOL = 1;

async function answer() {
  let msg;
  try {
    msg = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return { ok: false, error: "запрос не JSON" };
  }
  if (msg?.v !== PROTOCOL)
    return {
      ok: false,
      error: `договор стенда ${PROTOCOL}, в запросе ${msg?.v}: обновить сторону progon, ops/deploy-stand.sh`,
    };
  try {
    const dir = mkdtempSync(join(tmpdir(), "stand-"));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const [name, body] of Object.entries(msg.files))
      writeFileSync(join(dir, basename(name)), body);
    const { serve } = await import(pathToFileURL(join(dir, basename(msg.entry))).href);
    return serve(msg.request);
  } catch (err) {
    return { ok: false, error: `раннер не запустился: ${err?.message ?? err}` };
  }
}

process.stdout.write(JSON.stringify(await answer()));

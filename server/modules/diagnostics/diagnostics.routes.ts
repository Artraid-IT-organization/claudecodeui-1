/**
 * Клиентская диагностика ленты (поединок с транзиентными дублями, Егор 30.11.26).
 *
 * POST /api/diagnostics/client-event — одна строка JSON в файл-журнал
 * ~/cc2/data/client-diagnostics.jsonl (в изолированных копиях — рядом с базой).
 * Тело не проверяется по схеме глубоко: это телеметрия, а не контракт — важно
 * не потерять событие и не сломать клиента. Размер ограничен, чтобы журнал
 * не раздуло ошибкой самого клиента.
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';

const router = express.Router();

const MAX_BODY_CHARS = 4000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

function diagnosticsFile(): string {
  const base = process.env.DATABASE_PATH
    ? path.dirname(process.env.DATABASE_PATH)
    : path.join(process.env.HOME ?? '/tmp', 'cc2', 'data');
  return path.join(base, 'client-diagnostics.jsonl');
}

router.post('/client-event', (req, res) => {
  try {
    const line = JSON.stringify({ ...(req.body ?? {}), serverAt: new Date().toISOString() });
    if (line.length > MAX_BODY_CHARS) return res.status(413).json({ error: 'слишком длинное событие' });
    const file = diagnosticsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_FILE_BYTES) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch {
      // ротация не обязательна — главное не уронить приём
    }
    fs.appendFileSync(file, `${line}\n`);
    return res.json({ success: true });
  } catch (error) {
    console.error('Не удалось записать клиентскую диагностику:', error);
    return res.status(500).json({ error: 'запись не удалась' });
  }
});

export default router;

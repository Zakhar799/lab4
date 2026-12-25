import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { Command } from "commander";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
};

function checkFileExistsCallback(filePath, callback) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats || !stats.isFile()) {
      callback(new Error("Cannot find input file"));
      return;
    }
    callback(null);
  });
}

function toNumberOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseDatasetContent(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { error: "Файл даних порожній або пошкоджений" };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return { error: "Очікується JSON-масив об'єктів" };
    }
    return { data: parsed };
  } catch {
    const lines = trimmed.split(/\r?\n/);
    const records = [];
    for (const line of lines) {
      const clean = line.trim();
      if (!clean) continue;
      try {
        records.push(JSON.parse(clean));
      } catch {
        return { error: "Пошкоджений файл даних (некоректний JSON/NDJSON)" };
      }
    }
    return records.length > 0
      ? { data: records }
      : { error: "Пошкоджений файл даних" };
  }
}

function mapWeatherRecord(record, includeHumidity) {
  const item = {
    rainfall: toNumberOrNull(record?.Rainfall),
    pressure3pm: toNumberOrNull(record?.Pressure3pm),
  };

  if (includeHumidity) {
    item.humidity = toNumberOrNull(record?.Humidity3pm);
  }

  return item;
}

function sendJsonResponse(res, statusCode, payload, outputPath, onDone) {
  const body = JSON.stringify(payload, null, 2);

  if (!outputPath) {
    res.writeHead(statusCode, JSON_HEADERS);
    res.end(body);
    if (onDone) onDone();
    return;
  }

  fs.writeFile(outputPath, body, "utf8", (writeErr) => {
    if (writeErr) {
      const errBody = JSON.stringify(
        { error: "Не вдалося записати відповідь у файл" },
        null,
        2
      );
      res.writeHead(500, JSON_HEADERS);
      res.end(errBody);
      if (onDone) onDone();
      return;
    }
    res.writeHead(statusCode, JSON_HEADERS);
    res.end(body);
    if (onDone) onDone();
  });
}

const program = new Command();
program
  .name("main.js")
  .description("HTTP-сервер для аналізу weather.json (варіант 7)")
  .helpOption(false)
  .option("--help", "показати довідку")
  .requiredOption("-i, --input <path>", "шлях до файлу даних")
  .requiredOption("-h, --host <address>", "адреса сервера")
  .requiredOption("-p, --port <number>", "порт сервера")
  .option("-o, --output <path>", "файл для запису останньої відповіді")
  .exitOverride((err) => {
    if (err.code === "commander.helpDisplayed") {
      process.exit(0);
    }
    console.error(`Помилка: ${err.message}`);
    process.exit(1);
  });

if (process.argv.includes("--help")) {
  program.outputHelp();
  process.exit(0);
}

program.parse(process.argv);
const cliOpts = program.opts();

const portNumber = Number(cliOpts.port);
if (!Number.isInteger(portNumber) || portNumber <= 0 || portNumber > 65535) {
  console.error("Помилка: порт має бути коректним цілим числом (1-65535)");
  process.exit(1);
}

const inputPath = path.resolve(process.cwd(), cliOpts.input);
const outputPath = cliOpts.output ? path.resolve(process.cwd(), cliOpts.output) : null;

checkFileExistsCallback(inputPath, (existsErr) => {
  if (existsErr) {
    console.error("Cannot find input file");
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", `http://${cliOpts.host}:${portNumber}`);

      if (parsedUrl.pathname !== "/") {
        sendJsonResponse(res, 404, { error: "Маршрут не знайдено" }, outputPath);
        return;
      }

      const includeHumidity = parsedUrl.searchParams.get("humidity") === "true";
      const minRainfallRaw = parsedUrl.searchParams.get("min_rainfall");
      let minRainfall = null;

      if (minRainfallRaw !== null) {
        if (minRainfallRaw.trim() === "") {
          sendJsonResponse(res, 400, { error: "Параметр min_rainfall має бути числом" }, outputPath);
          return;
        }
        const parsedMin = Number(minRainfallRaw);
        if (!Number.isFinite(parsedMin)) {
          sendJsonResponse(res, 400, { error: "Параметр min_rainfall має бути числом" }, outputPath);
          return;
        }
        minRainfall = parsedMin;
      }

      fs.readFile(inputPath, "utf8", (readErr, rawText) => {
        if (readErr) {
          const status = readErr.code === "ENOENT" ? 404 : 500;
          const message =
            readErr.code === "ENOENT"
              ? "Файл даних не знайдено"
              : "Помилка читання файлу даних";
          sendJsonResponse(res, status, { error: message }, outputPath);
          return;
        }

        const parsedResult = parseDatasetContent(rawText);
        if (parsedResult.error) {
          sendJsonResponse(res, 400, { error: parsedResult.error }, outputPath);
          return;
        }

        const filtered = parsedResult.data.filter((record) => {
          if (minRainfall === null) return true;
          const rainfallNum = toNumberOrNull(record?.Rainfall);
          return rainfallNum !== null && rainfallNum > minRainfall;
        });

        const result = filtered.map((record) => mapWeatherRecord(record, includeHumidity));
        sendJsonResponse(res, 200, result, outputPath);
      });
    } catch {
      sendJsonResponse(res, 500, { error: "Внутрішня помилка сервера" }, outputPath);
    }
  });

  server.on("error", (serverErr) => {
    console.error(`Помилка сервера: ${serverErr.message}`);
    process.exit(1);
  });

  server.listen(portNumber, cliOpts.host, () => {
    console.log(`Server running at http://${cliOpts.host}:${portNumber}/`);
  });
});

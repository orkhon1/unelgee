import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const page = await readFile(new URL("./index.html", import.meta.url));
const dataFile = resolve(process.env.QUIZ_DATA_FILE || "quiz-results.json");
const pagesOrigin = process.env.QUIZ_PAGES_ORIGIN || "https://orkhon1.github.io";
const digest = value => createHash("sha256").update(value).digest();
const pinHash = digest(process.env.QUIZ_TEACHER_PIN || "1234");
const failures = new Map();
const limitWindow = 5 * 60 * 1000;

let rows = [];
try {
  rows = JSON.parse(await readFile(dataFile, "utf8"));
  if (!Array.isArray(rows)) throw new Error("Invalid quiz data file");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

// Нэг сервер дээр зэрэг ирсэн илгээлтийг дарааллаар нь найдвартай хадгална.
let pendingWrite = Promise.resolve();
function updateAnswers(update) {
  const write = pendingWrite.then(async () => {
    const next = update(rows);
    if (next === rows) return;
    const temporary = dataFile + ".tmp";
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
    await rename(temporary, dataFile);
    rows = next;
  });
  pendingWrite = write.catch(() => {});
  return write;
}

async function readJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
    throw new Error("Expected JSON");
  }
  const chunks = [];
  let size = 0;
  let oversized = false;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) oversized = true;
    if (!oversized) chunks.push(chunk);
  }
  if (oversized) throw new Error("Request too large");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (request.method === "GET" && ["/", "/index.html"].includes(request.url)) {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(page);
    return;
  }
  const origin = request.headers.origin;
  const forwardedProto = process.env.QUIZ_PUBLIC_ORIGIN;
  const ownOrigins = ["http://" + request.headers.host, "https://" + request.headers.host, forwardedProto];
  if (origin && origin !== pagesOrigin && !ownOrigins.includes(origin)) return send(response, 403, {});
  if (origin === pagesOrigin) {
    response.setHeader("Access-Control-Allow-Origin", pagesOrigin);
    response.setHeader("Vary", "Origin");
  }
  if (!["/api/answers", "/api/report", "/api/clear-answers"].includes(request.url)) return send(response, 404, {});
  if (request.method === "OPTIONS") {
    response.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type" });
    response.end();
    return;
  }
  if (request.method !== "POST") return send(response, 405, {});
  let input;
  try {
    input = await readJson(request);
    if (!input || typeof input !== "object") return send(response, 400, {});
  } catch {
    return send(response, 400, {});
  }

  if (request.url !== "/api/answers") {
    const address = request.socket.remoteAddress;
    const now = Date.now();
    for (const [ip, attempt] of failures) {
      if (now >= attempt.until) failures.delete(ip);
    }
    const attempts = failures.get(address);
    if (attempts?.count >= 5) return send(response, 429, {});
    if (typeof input.pin !== "string" || input.pin.length > 32 || !timingSafeEqual(digest(input.pin), pinHash)) {
      failures.set(address, { count: (attempts?.count || 0) + 1, until: attempts?.until || now + limitWindow });
      return send(response, 401, {});
    }
    failures.delete(address);
    if (request.url === "/api/report") {
      return send(response, 200, { latestId: rows[0]?.id ?? null, rows: rows.map(({ id, ...row }) => row) });
    }
    if (typeof input.latestId !== "string" || !/^[0-9a-f]{32}$/.test(input.latestId)) {
      return send(response, 400, {});
    }
    try {
      await updateAnswers(current => {
        const boundary = current.findIndex(row => row.id === input.latestId);
        return boundary < 0 ? current : current.slice(0, boundary);
      });
      return send(response, 200, { cleared: true });
    } catch {
      return send(response, 500, {});
    }
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  const group = typeof input.group === "string" ? input.group.trim() : "";
  if (!name || name.length > 80 || !group || group.length > 20) return send(response, 400, {});
  let grade;
  try {
    grade = gradeQuiz(input);
  } catch {
    return send(response, 400, {});
  }
  try {
    const entry = { id: input.id, name, group, time: new Date().toISOString(), ...grade };
    await updateAnswers(current => current.some(row => row.id === entry.id) ? current : [entry, ...current]);
    return send(response, 200, { saved: true });
  } catch (error) {
    console.error("Quiz data write failed:", error.code || error.name);
    return send(response, 500, {});
  }
});

server.listen(Number(process.env.PORT || 8080), process.env.HOST || "0.0.0.0", () => {
  console.log("Quiz server listening on port " + server.address().port);
});

function gradeQuiz(submission) {
  const validId = typeof submission?.id === "string" && /^[0-9a-f]{32}$/.test(submission.id);
  if (!validId || !Array.isArray(submission.responses) || submission.responses.length !== 4) {
    throw new Error("Илгээлтийн бүтэц буруу байна.");
  }
  const layer = { sky: "Тэнгэр", sun: "Нар", mountain: "Уул", hero: "Баатар", cloud: "Үүл" };
  const choices = [
    "А. Зургийг устгах хэрэгсэл",
    "Б. Зургийн хэсгүүдийг давхарлан байрлуулах арга",
    "В. Зургийн өнгө солих арга",
    "Г. Зургийг хэвлэх тохиргоо"
  ];
  const orders = ["sky,mountain,sun,hero", "sky,sun,mountain,hero"];
  const rules = [
    [value => Number.isInteger(value) && value >= 0 && value < choices.length,
      value => value === 1, value => choices[value], 4],
    [value => orders.includes(value), value => value === orders[1],
      value => value.split(",").map(id => layer[id]).join(" → "), 2],
    [value => typeof value === "string" && Object.prototype.hasOwnProperty.call(layer, value) && value !== "hero",
      value => value === "cloud", value => layer[value], 4],
    [value => Number.isInteger(value) && value >= 0 && value <= 100,
      value => value >= 45 && value <= 55, value => value + "%", 101]
  ];
  let first = 0;
  const labels = submission.responses.map((history, index) => {
    const [valid, correct, label, max] = rules[index];
    if (!Array.isArray(history) || !history.length || history.length > max ||
      new Set(history).size !== history.length ||
      history.some((value, at) => !valid(value) || correct(value) !== (at === history.length - 1))) {
      throw new Error("Даалгаврын хариулт буруу бүтэцтэй байна.");
    }
    if (history.length === 1) first += 1;
    return history.map(label).join(" | ");
  });
  return { labels, first, xp: first * 100 + (rules.length - first) * 60 };
}

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const topics = new Set(["delivery", "pricing", "other"]);
const manualReview = { status: "manual_review", topic: null, draft: null };
const modelTimeoutMs = 300;

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function classifyWithDeadline(text) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Model timed out"));
    }, modelTimeoutMs);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function handleTriage(request, response) {
  let input;
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return json(response, 400, { status: "invalid_input" });
  }
  if (typeof input?.text !== "string" || !input.text.trim()) {
    return json(response, 400, { status: "invalid_input" });
  }

  let body = manualReview;
  try {
    const result = JSON.parse(await classifyWithDeadline(input.text.trim()));
    if (topics.has(result?.topic) && typeof result.draft === "string" && result.draft.trim()) {
      body = { status: "ready", topic: result.topic, draft: result.draft.trim() };
    }
  } catch {
    // A provider failure is an expected outcome for triage, not an API failure.
  }
  return json(response, 200, body);
}

export function createTriageServer() {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method === "POST" && request.url === "/api/triage") {
      await handleTriage(request, response);
      return;
    }
    json(response, 404, { status: "not_found" });
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createTriageServer().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}

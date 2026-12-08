import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createTriageServer } from "../server.mjs";

const manual = { status: "manual_review", topic: null, draft: null };
const server = createTriageServer();
let base;

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

const post = (body) => fetch(base + "/api/triage", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body,
});

test("empty, missing, non-string input and malformed JSON return 400", async () => {
  for (const body of ["", "{", "null", "[]", "{}", '{"text":52}', '{"text":""}', '{"text":"  \\n  "}']) {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  }
});

test("ready responses have an allowed topic and a nonempty draft", async () => {
  for (const [text, topic] of [["Доставка заказа", "delivery"], ["Стоимость заказа", "pricing"], ["Подскажите детали", "other"]]) {
    const response = await post(JSON.stringify({ text }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, "ready");
    assert.equal(body.topic, topic);
    assert.ok(body.draft.trim());
  }
});

test("provider error, malformed JSON, invalid topic and blank draft fall back", async () => {
  for (const text of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    const response = await post(JSON.stringify({ text }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), manual, text);
  }
});

test("timeout returns manual review before the slow provider finishes", async () => {
  const start = performance.now();
  const response = await post(JSON.stringify({ text: "[timeout]" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), manual);
  assert.ok(performance.now() - start < 1_050, "must not wait for the 1,200 ms mock");
});

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
function page(fetchImpl) {
  let onSubmit;
  const elements = Object.fromEntries(["#message", "#status", "#result", "#topic", "#draft"]
    .map((key) => [key, { value: "", textContent: "", hidden: true, focus() {} }]));
  runInNewContext(html.match(/<script type="module">([\s\S]*?)<\/script>/)[1], {
    document: {
      querySelector: (selector) => selector === "form"
        ? { addEventListener: (_, handler) => { onSubmit = handler; } }
        : elements[selector],
    },
    fetch: fetchImpl,
  });
  return {
    elements,
    submit: (value) => {
      elements["#message"].value = value;
      return onSubmit({ preventDefault() {} });
    },
  };
}

test("the page clears the previous topic and draft on manual review and on blank input", async () => {
  let requests = 0;
  const { elements, submit } = page((url, options) => {
    requests++;
    return fetch(base + url, options);
  });

  await submit("Цена заказа");
  assert.equal(elements["#topic"].textContent, "Цена");
  assert.match(elements["#draft"].textContent, /Спасибо/);
  assert.equal(elements["#result"].hidden, false);

  await submit("[empty-draft]");
  assert.match(elements["#status"].textContent, /ручной разбор/);
  assert.equal(elements["#draft"].textContent, "");
  assert.equal(elements["#topic"].textContent, "");
  assert.equal(elements["#result"].hidden, true);

  await submit("  ");
  assert.match(elements["#status"].textContent, /Введите текст/);
  assert.equal(requests, 2, "the page does not send blank input");
});

test("network failures clear the draft and leave the input available", async () => {
  const { elements, submit } = page(async () => { throw new Error("offline"); });
  await submit("Исходная заявка");
  assert.match(elements["#status"].textContent, /ручной разбор/);
  assert.equal(elements["#draft"].textContent, "");
  assert.equal(elements["#message"].value, "Исходная заявка");
});

test("an older failure cannot replace the latest result", async () => {
  const requests = [];
  const { elements, submit } = page(() => new Promise((resolve) => requests.push(resolve)));
  const first = submit("Первый запрос");
  const second = submit("Второй запрос");
  requests[1]({ ok: true, status: 200, json: async () => ({ status: "ready", topic: "other", draft: "Новый ответ" }) });
  await second;
  requests[0]({ ok: true, status: 200, json: async () => manual });
  await first;
  assert.equal(elements["#draft"].textContent, "Новый ответ");
  assert.equal(elements["#result"].hidden, false);
});

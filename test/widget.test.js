import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

function element() {
  return {
    style: {}, value: "", listeners: {}, classList: { add() {} },
    addEventListener(event, handler) { this.listeners[event] = handler; },
    appendChild() {},
  };
}

async function boot(file, scriptOrigin, slug) {
  const elements = [];
  const ids = new Map();
  const requests = [];
  const source = await readFile(new URL("../public/" + file, import.meta.url), "utf8");
  const document = {
    body: element(),
    currentScript: { src: scriptOrigin + "/public/widget.js", getAttribute: () => slug },
    createElement() {
      const node = element();
      elements.push(node);
      return node;
    },
    getElementById(id) {
      if (!ids.has(id)) ids.set(id, element());
      return ids.get(id);
    },
  };
  vm.runInNewContext(file.endsWith("html") ? source.match(/<script>([\s\S]+)<\/script>/)[1] : source, {
    document, URL, URLSearchParams, crypto: { randomUUID },
    location: { search: "?businessSlug=" + slug },
    async fetch(url, { body }) {
      requests.push({ url: new URL(url, scriptOrigin).href, ...JSON.parse(body) });
      return { ok: true, async json() { return { reply: "Sample reply", confirmationToken: requests.length === 1 ? "quote-token" : null }; } };
    },
  });
  return {
    requests,
    async send(message) {
      const input = ids.get("input") || elements.find(({ type }) => type === "text");
      const button = ids.get("send") || elements.find(({ innerText }) => innerText === "Send");
      input.value = message;
      await button.listeners.click();
    },
  };
}

test("embedded widget uses the script origin, keeps one session, and sends only current typed contact details", async () => {
  const widget = await boot("widget.js", "https://staging.zyra.example", "clinic");
  await widget.send("07700900111");
  await widget.send("confirm");
  const [first, second] = widget.requests;
  assert.equal(first.url, "https://staging.zyra.example/chat");
  assert.equal(first.businessSlug, "clinic");
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.confirmationToken, "quote-token");
  assert.equal(second.message, "confirm");
  const separate = await boot("widget.js", "https://staging.zyra.example", "clinic");
  await separate.send("confirm");
  assert.notEqual(separate.requests[0].sessionId, first.sessionId);
});

test("demo uses its own origin and configurable business slug with a confirmation token", async () => {
  const demo = await boot("demo-chat.html", "http://localhost:3000", "studio");
  await demo.send("book");
  await demo.send("confirm");
  assert.equal(demo.requests[0].url, "http://localhost:3000/chat");
  assert.equal(demo.requests[0].businessSlug, "studio");
  assert.equal(demo.requests[1].confirmationToken, "quote-token");
  assert.equal(demo.requests[1].sessionId, demo.requests[0].sessionId);
});

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ImageModel } from "@earendil-works/pi-ai";
import { CHAT_API, DEFAULT_SEARCH, IMAGES_API, buildRequest, scanTargets, generateImages, imagesSize, parseResponse, pickImageModels, readConfig, writeModel } from "./images.ts";

const model = (api: string): ImageModel<string> => ({ type: "image", id: "m", name: "m", api, provider: "p", baseUrl: "http://x/v1/", input: ["text", "image"], output: ["image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const red = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

test("each provider's search picks its image models and which API makes them", () => {
  const ids = ["gpt-5", "gpt-image-2", "GPT-Image-1.5", "gemini-3.1-flash-image", "gemini-3-pro"];
  assert.deepEqual(pickImageModels(ids, { match: "image", chat: "^gemini" }), [
    { id: "GPT-Image-1.5", api: IMAGES_API },
    { id: "gemini-3.1-flash-image", api: CHAT_API },
    { id: "gpt-image-2", api: IMAGES_API },
  ]);
});

test("the scan takes OpenAI-style providers without image models of their own, and a listed provider's pattern wins", () => {
  const available = [
    { provider: "proxy", api: "openai-completions" },
    { provider: "proxy", api: "openai-completions" },
    { provider: "anthropic", api: "anthropic-messages" },
    { provider: "openrouter", api: "openai-completions" },
    { provider: "local", api: "openai-responses" },
  ];
  const targets = scanTargets(available, new Set(["openrouter"]), { providers: { local: { match: "^sd-" } } });
  assert.deepEqual([...targets], [
    ["local", { search: { match: "^sd-" }, listed: true }],
    ["proxy", { search: DEFAULT_SEARCH, listed: false }],
  ]);
  const ids = ["gpt-5", "gpt-image-2", "gemini-3.1-flash-image", "gemini-3-pro", "dall-e-3", "text-embedding-3"];
  assert.deepEqual(pickImageModels(ids, DEFAULT_SEARCH).map(({ id, api }) => `${id}:${api}`), [`dall-e-3:${IMAGES_API}`, `gemini-3.1-flash-image:${CHAT_API}`, `gpt-image-2:${IMAGES_API}`]);
});

test("config: missing file is empty, bad values fail, writeModel keeps the providers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-image-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "pi-image.json");
  assert.deepEqual(readConfig(file), { providers: {} });
  writeFileSync(file, JSON.stringify({ providers: { a: { match: "(" } } }));
  assert.throws(() => readConfig(file), /Invalid regular expression/);
  writeFileSync(file, JSON.stringify({ model: "no-slash", providers: {} }));
  assert.throws(() => readConfig(file), /provider\/id/);
  writeFileSync(file, JSON.stringify({ providers: { a: { match: "image", chat: "^gemini" } } }));
  writeModel(file, "a/gpt-image-2");
  assert.deepEqual(readConfig(file), { model: "a/gpt-image-2", providers: { a: { match: "image", chat: "^gemini" } } });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).model, "a/gpt-image-2");
});

test("/images sizes: WxH wins, ratios pick the nearest shape", () => {
  assert.equal(imagesSize(), "1024x1024");
  assert.equal(imagesSize({ aspectRatio: "16:9" }), "1536x1024");
  assert.equal(imagesSize({ aspectRatio: "9:16" }), "1024x1536");
  assert.equal(imagesSize({ aspectRatio: "16:9", size: "1024x1024" }), "1024x1024");
});

test("requests: generations without input images, edits with them, chat with modalities", () => {
  const text = { type: "text" as const, text: "a fox" };
  assert.equal(buildRequest(model(IMAGES_API), { input: [text] }).path, "/images/generations");
  const edit = buildRequest(model(IMAGES_API), { input: [text, red] });
  assert.equal(edit.path, "/images/edits");
  assert.deepEqual((edit.body as any).images, [{ image_url: "data:image/png;base64,AAAA" }]);
  const chat = buildRequest(model(CHAT_API), { input: [text, red] }, { aspectRatio: "16:9", size: "2K" });
  assert.equal(chat.path, "/chat/completions");
  assert.deepEqual((chat.body as any).image_config, { aspect_ratio: "16:9", image_size: "2K" });
  assert.equal((chat.body as any).messages[0].content[1].image_url.url, "data:image/png;base64,AAAA");
  assert.throws(() => buildRequest(model(IMAGES_API), { input: [red] }), /prompt is required/);
});

test("responses: b64 data and chat data URLs become image blocks", () => {
  assert.deepEqual(parseResponse(model(IMAGES_API), { data: [{ b64_json: "QQ" }] }), [{ type: "image", data: "QQ", mimeType: "image/png" }]);
  const chat = { choices: [{ message: { content: "here", images: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/" } }] } }] };
  assert.deepEqual(parseResponse(model(CHAT_API), chat), [{ type: "text", text: "here" }, { type: "image", data: "/9j/", mimeType: "image/jpeg" }]);
});

test("generateImages sends the key, and reports HTTP errors and empty answers without throwing", async () => {
  let seen: { url: string; auth: string | null } | undefined;
  const ok = (async (url: string, init: RequestInit) => {
    seen = { url, auth: new Headers(init.headers).get("authorization") };
    return new Response(JSON.stringify({ data: [{ b64_json: "QQ" }] }));
  }) as typeof fetch;
  const done = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { apiKey: "k", fetch: ok });
  assert.equal(done.stopReason, "stop");
  assert.deepEqual(seen, { url: "http://x/v1/images/generations", auth: "Bearer k" });
  const failed = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { fetch: (async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 })) as typeof fetch });
  assert.deepEqual([failed.stopReason, failed.errorMessage], ["error", "nope"]);
  const empty = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { fetch: (async () => new Response("{}")) as typeof fetch });
  assert.match(empty.errorMessage ?? "", /returned no image/);
});

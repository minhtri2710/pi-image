import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ImageModel } from "@earendil-works/pi-ai";
import { CHAT_API, IMAGES_API, buildRequest, readBoundedText, candidates, choiceOf, choose, generateImages, imagesSize, parseResponse, readConfig, scanTargets, sniff, writeConfig, type Config } from "./images.ts";
import { readImage } from "./index.ts";

const model = (api: string): ImageModel<string> => ({ type: "image", id: "m", name: "m", api, provider: "p", baseUrl: "http://x/v1/", input: ["text", "image"], output: ["image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const red = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

test("the scan asks OpenAI-style providers without image models of their own", () => {
  const available = [
    { provider: "proxy", api: "openai-completions" },
    { provider: "proxy", api: "openai-completions" },
    { provider: "anthropic", api: "anthropic-messages" },
    { provider: "openrouter", api: "openai-completions" },
    { provider: "local", api: "openai-responses" },
  ];
  assert.deepEqual(scanTargets(available, new Set(["openrouter"])), ["local", "proxy"]);
});

test("candidates: image ids from the scan with their endpoint, plus saved models the scan no longer finds", () => {
  const found = { proxy: ["gpt-5", "gpt-image-2", "gemini-3.1-flash-image", "dall-e-3", "text-embedding-3"] };
  assert.deepEqual(candidates(found, { models: { "old/flux-1": "images" } }), {
    "old/flux-1": "images",
    "proxy/dall-e-3": "images",
    "proxy/gemini-3.1-flash-image": "chat",
    "proxy/gpt-image-2": "images",
  });
});

test("choices: a new default demotes the old one, turning the default off unsets it", () => {
  let config: Config = { models: {} };
  config = choose(config, "p/a", "images", "default");
  config = choose(config, "p/b", "chat", "default");
  assert.deepEqual(config, { model: "p/b", models: { "p/a": "images", "p/b": "chat" } });
  assert.deepEqual([choiceOf(config, "p/a"), choiceOf(config, "p/b"), choiceOf(config, "p/c")], ["on", "default", "off"]);
  config = choose(config, "p/b", "chat", "off");
  assert.deepEqual(config, { models: { "p/a": "images" } });
});

test("config: missing file is empty, saved models read back, bad values fail", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-image-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "pi-image.json");
  assert.deepEqual(readConfig(file), { models: {} });
  const config: Config = { model: "p/gpt-image-2", models: { "p/gpt-image-2": "images", "p/gemini-image": "chat" } };
  writeConfig(file, config);
  assert.deepEqual(readConfig(file), config);
  writeFileSync(file, JSON.stringify({ models: { "no-slash": "images" } }));
  assert.throws(() => readConfig(file), /provider\/id/);
  writeFileSync(file, JSON.stringify({ model: "p/x", models: {} }));
  assert.throws(() => readConfig(file), /one of its models/);
  writeFileSync(file, "null");
  assert.throws(() => readConfig(file), /JSON object/);
  writeFileSync(file, "[]");
  assert.throws(() => readConfig(file), /JSON object/);
});

test("/images sizes: WxH wins, ratios pick the nearest shape", () => {
  assert.equal(imagesSize(), "1024x1024");
  assert.equal(imagesSize({ aspectRatio: "16:9" }), "1536x1024");
  assert.equal(imagesSize({ aspectRatio: "9:16" }), "1024x1536");
  assert.equal(imagesSize({ aspectRatio: "16:9", size: "1024x1024" }), "1024x1024");
  assert.deepEqual(["16:9", "9:16", "1:1"].map((aspectRatio) => imagesSize({ aspectRatio }, "dall-e-3")), ["1792x1024", "1024x1792", "1024x1024"]);
  assert.equal(imagesSize({ aspectRatio: "16:9" }, "dall-e-2"), "1024x1024");
});

test("generateImages keeps PNG, JPEG, WebP and GIF by their bytes, refuses other files, and reads an error body that is not an object", async () => {
  const reply = (b64: string) => (async () => new Response(JSON.stringify({ data: [{ b64_json: b64, mime_type: "image/png" }] }))) as typeof fetch;
  const input = { input: [{ type: "text" as const, text: "x" }] };
  const png = await generateImages(model(IMAGES_API), input, { fetch: reply(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64")) });
  assert.equal(png.stopReason, "stop");
  const gifLabelledPng = await generateImages(model(IMAGES_API), input, { fetch: reply(Buffer.from("GIF89a..").toString("base64")) });
  assert.equal(gifLabelledPng.output[0].type === "image" && gifLabelledPng.output[0].mimeType, "image/gif");
  for (const bytes of ["<svg xmlns='http://www.w3.org/2000/svg'/>", "%PDF-1.7", "BM123456"]) {
    const refused = await generateImages(model(IMAGES_API), input, { fetch: reply(Buffer.from(bytes).toString("base64")) });
    assert.deepEqual([refused.stopReason, /not a PNG, JPEG, WebP or GIF/.test(refused.errorMessage ?? "")], ["error", true], bytes);
  }
  const odd = await generateImages(model(IMAGES_API), input, { fetch: (async () => new Response(JSON.stringify({ error: "plain text" }), { status: 500 })) as typeof fetch });
  assert.deepEqual([odd.stopReason, odd.errorMessage], ["error", "HTTP 500"]);
  const nonString = await generateImages(model(IMAGES_API), input, { fetch: (async () => new Response(JSON.stringify({ error: { message: { a: 1 } } }), { status: 500 })) as typeof fetch });
  assert.equal(nonString.errorMessage, "HTTP 500");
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
    return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUg==" }] }));
  }) as typeof fetch;
  const done = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { apiKey: "k", fetch: ok });
  assert.equal(done.stopReason, "stop");
  assert.deepEqual(seen, { url: "http://x/v1/images/generations", auth: "Bearer k" });
  const failed = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { fetch: (async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 })) as typeof fetch });
  assert.deepEqual([failed.stopReason, failed.errorMessage], ["error", "nope"]);
  const empty = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { fetch: (async () => new Response("{}")) as typeof fetch });
  assert.match(empty.errorMessage ?? "", /returned no image/);
});

test("input images: only regular files whose bytes match their extension", async (t) => {
  const { readImage } = await import("./index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-image-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  writeFileSync(join(dir, "ok.png"), png);
  writeFileSync(join(dir, "fake.png"), "secret=1");
  assert.deepEqual(await readImage(dir, "ok.png"), { type: "image", mimeType: "image/png", data: png.toString("base64") });
  await assert.rejects(readImage(dir, "fake.png"), /contents are not image\/png/);
  await assert.rejects(readImage(dir, "."), /not a png/);
  mkdirSync(join(dir, "d.png"));
  await assert.rejects(readImage(dir, "d.png"), /not a regular file/);
  // A file past the limit is refused before it is read; the read is asynchronous, so other work runs meanwhile.
  writeFileSync(join(dir, "big.png"), Buffer.concat([png, Buffer.alloc(20 * 1024 * 1024)]));
  let ticked = false;
  setImmediate(() => { ticked = true; });
  await assert.rejects(readImage(dir, "big.png"), /larger than 20 MiB/);
  const reading = readImage(dir, "ok.png");
  assert.ok(reading instanceof Promise);
  await reading;
  assert.ok(ticked);
});

test("pruneOldImageDirs removes only old pi-image directories containing generated images, never symlinks or foreign files", async (t) => {
  const { pruneOldImageDirs } = await import("./index.ts");
  const root = mkdtempSync(join(tmpdir(), "pi-image-prune-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const stale = join(root, "pi-image-stale123");
  const recent = join(root, "pi-image-recent123");
  const foreign = join(root, "pi-image-foreign123");
  const outside = join(root, "outside");
  const link = join(root, "pi-image-symlink123");
  const loose = join(root, "pi-image-loose1234");
  for (const d of [stale, recent, foreign, outside, loose]) mkdirSync(d);
  // Only a private directory is ours to empty in the shared temp dir.
  for (const d of [stale, recent, foreign]) chmodSync(d, 0o700);
  chmodSync(loose, 0o755);
  writeFileSync(join(loose, "1.png"), "x");
  utimesSync(loose, old, old);
  writeFileSync(join(stale, "1.png"), "x");
  writeFileSync(join(recent, "1.png"), "x");
  writeFileSync(join(foreign, "notes.txt"), "keep");
  writeFileSync(join(outside, "1.png"), "keep");
  symlinkSync(outside, link);
  utimesSync(stale, old, old);
  utimesSync(foreign, old, old);
  utimesSync(outside, old, old);
  const pruning = pruneOldImageDirs(root);
  assert.ok(pruning instanceof Promise);
  await pruning;
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(loose), true);
  assert.equal(existsSync(foreign), true);
  assert.equal(existsSync(link), true);
  assert.equal(existsSync(join(outside, "1.png")), true);
});

test("generateImages rejects oversized HTTP responses without buffering them", async () => {
  const huge = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, {
    fetch: (async () => new Response("{}", { headers: { "content-length": String(60 * 1024 * 1024) } })) as typeof fetch,
  });
  assert.equal(huge.stopReason, "error");
  assert.match(huge.errorMessage ?? "", /larger than 50 MiB/);
});

test("candidates never offers an id readConfig would refuse", () => {
  const found = { proxy: ["ok-image", "bad image", "ctl-image\u001b[31m", "slash/image"], "bad provider": ["x-image"] };
  assert.deepEqual(Object.keys(candidates(found, { models: {} })), ["proxy/ok-image", "proxy/slash/image"]);
});

test("/image-model rereads pi-image.json, and a provider's oversized model list is reported, not buffered", async (t) => {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme();
  const { default: extension } = await import("./index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-image-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR, realFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }); });
  const handlers: Record<string, any> = {}, commands: Record<string, any> = {};
  extension({ on: (name: string, handler: any) => { handlers[name] = handler; }, registerTool() {}, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerProvider() {}, unregisterProvider() {} } as any);
  const notes: string[] = [];
  const chat = { provider: "proxy", api: "openai-completions", baseUrl: "http://proxy.invalid/v1" };
  let shown: any;
  const ctx: any = {
    mode: "tui",
    modelRegistry: { getAvailableOfType: async () => [chat], getModelsOfType: (type: string) => (type === "chat" ? [chat] : []), getApiKeyAndHeaders: async () => ({ ok: true }) },
    ui: { notify: (message: string) => notes.push(message), setStatus() {}, custom: async (factory: any) => { shown = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_c: string, text: string) => text }, undefined, () => {}); } },
  };
  const file = join(dir, "pi-image.json");
  writeFileSync(file, "{ not json");
  await handlers.session_start({}, ctx);
  assert.equal(notes.length, 1);
  // The file is fixed by hand after the session started: /image-model reads it again instead of keeping the old error.
  writeFileSync(file, JSON.stringify({ models: { "proxy/old-image": "images" } }));
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: "new-image" }] }))) as typeof fetch;
  await commands["image-model"].handler("", ctx);
  assert.ok(shown, "the picker opened");
  const screen = shown.render(120).join("\n");
  assert.match(screen, /proxy\/old-image/);
  assert.match(screen, /proxy\/new-image/);
  // A list over the cap is not read.
  shown = undefined;
  globalThis.fetch = (async () => new Response("{}", { headers: { "content-length": String(100 * 1024 * 1024) } })) as typeof fetch;
  await commands["image-model"].handler("", ctx);
  assert.match(shown.render(400).join(" ").replace(/\s+/g, " "), /Not scanned: proxy: response larger than/);
});

test("responses: empty, malformed and non-image entries are skipped, not thrown on, and the type is lower case", () => {
  assert.deepEqual(parseResponse(model(IMAGES_API), { data: [{ b64_json: "" }, null, 3, { b64_json: "QQ", mime_type: "IMAGE/WEBP" }, { b64_json: "QQ", mime_type: "text/html" }] }), [{ type: "image", data: "QQ", mimeType: "image/webp" }, { type: "image", data: "QQ", mimeType: "image/png" }]);
  assert.deepEqual(parseResponse(model(IMAGES_API), { data: "no" }), []);
  assert.deepEqual(parseResponse(model(CHAT_API), { choices: [null, { message: { content: " hi ", images: [null, { image_url: null }, { image_url: { url: "data:text/html;base64,QQ" } }, { image_url: { url: "data:Image/JPEG;base64,QQ" } }] } }] }), [{ type: "text", text: "hi" }, { type: "image", mimeType: "image/jpeg", data: "QQ" }]);
  assert.deepEqual(parseResponse(model(CHAT_API), { choices: [{ message: { images: "x" } }] }), []);
});

test("generateImages stops at timeoutMs, and a body that streams past the cap is refused", async () => {
  const hang = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  const slow = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { fetch: hang, timeoutMs: 20 });
  assert.equal(slow.stopReason, "error");
  assert.match(slow.errorMessage ?? "", /timeout|timed out/i);
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(10)); } });
  await assert.rejects(readBoundedText(new Response(stream), 25), /larger than/);
});

async function imageSession(t: { after(fn: () => void): void }, config: object) {
  const { initTheme } = await import("@earendil-works/pi-coding-agent");
  initTheme();
  const { default: extension } = await import("./index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-image-agent-"));
  const prior = process.env.PI_CODING_AGENT_DIR, realFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }); });
  const handlers: Record<string, any> = {}, commands: Record<string, any> = {}, tools: Record<string, any> = {}, providers: any[] = [];
  extension({ on: (name: string, handler: any) => { handlers[name] = handler; }, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, registerProvider: (_name: string, value: any) => { providers.push(value); }, unregisterProvider() {} } as any);
  const file = join(dir, "pi-image.json");
  writeFileSync(file, JSON.stringify(config));
  return { handlers, commands, tools, providers, file };
}

test("generate: takes the OpenAI-style chat model's URL and key, lets the caller's headers win, and keeps the model's registered name", async (t) => {
  const { handlers, providers } = await imageSession(t, { models: { "proxy/gpt-image-1": "images" } });
  const other = { provider: "proxy", api: "anthropic-messages", baseUrl: "http://wrong.invalid" };
  const chat = { provider: "proxy", api: "openai-completions", baseUrl: "http://proxy.invalid/v1" };
  const ctx: any = { ui: { notify() {} }, modelRegistry: { getModelsOfType: () => [other, chat], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { "x-a": "provider", "x-b": "provider" } }) } };
  await handlers.session_start({}, ctx);
  let seen: { url: string; headers: Headers } | undefined;
  const fetcher = (async (url: string, init: RequestInit) => { seen = { url, headers: new Headers(init.headers) }; return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUg==" }] })); }) as typeof fetch;
  const registered = { ...model(IMAGES_API), id: "proxy/gpt-image-1" };
  const result = await providers.at(-1).images[IMAGES_API].generateImages(registered, { input: [{ type: "text", text: "x" }] }, { headers: { "x-a": "caller" }, fetch: fetcher });
  assert.equal(result.stopReason, "stop");
  assert.equal(result.model, "proxy/gpt-image-1");
  assert.equal(seen!.url, "http://proxy.invalid/v1/images/generations");
  assert.deepEqual([seen!.headers.get("x-a"), seen!.headers.get("x-b"), seen!.headers.get("authorization")], ["caller", "provider", "Bearer k"]);
});

test("generate_image saves what the model returns in a private directory with its type's extension, and reports a failed generation", async (t) => {
  const { tools, handlers } = await imageSession(t, { models: { "proxy/m": "images" } });
  let answer: any = { stopReason: "stop", output: [{ type: "text", text: "note" }, { type: "image", mimeType: "image/webp", data: Buffer.from("hello").toString("base64") }] };
  const ctx: any = { cwd: tmpdir(), ui: { notify() {} }, modelRegistry: { getModelOfType: () => ({ provider: "pi-image", id: "proxy/m" }), generateImages: async () => answer } };
  await handlers.session_start({}, ctx);
  const done = await tools.generate_image.execute("id", { prompt: "p" }, undefined, undefined, ctx);
  const [path] = done.details.paths as string[];
  t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
  assert.match(path, /pi-image-[^/]+\/1\.webp$/);
  assert.equal(readFileSync(path, "utf8"), "hello");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  answer = { stopReason: "error", errorMessage: "boom", output: [] };
  await assert.rejects(tools.generate_image.execute("id", { prompt: "p" }, undefined, undefined, ctx), /boom/);
});

test("generate: a registered model whose id is not source/id fails as an error result, not a crash", async (t) => {
  const { handlers, providers } = await imageSession(t, { models: { "proxy/m": "images" } });
  await handlers.session_start({}, { ui: { notify() {} }, modelRegistry: { getModelsOfType: () => [] } });
  const result = await providers.at(-1).images[IMAGES_API].generateImages({ ...model(IMAGES_API), id: "noslash" }, { input: [{ type: "text", text: "x" }] });
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /noslash is not named source\/id/);
});

test("generate_image hands generate() the registry of its own call, not the one session_start saw", async (t) => {
  const { tools, handlers, providers } = await imageSession(t, { models: { "proxy/m": "images" } });
  const chat = { provider: "proxy", api: "openai-completions", baseUrl: "http://proxy.invalid/v1" };
  await handlers.session_start({}, { ui: { notify() {} }, modelRegistry: { getModelsOfType: () => [] } });
  const used: string[] = [];
  const ctx: any = { cwd: tmpdir(), ui: { notify() {} }, modelRegistry: {
    getModelOfType: () => ({ ...model(IMAGES_API), provider: "pi-image", id: "proxy/m" }),
    getModelsOfType: () => [chat],
    getApiKeyAndHeaders: async () => { used.push("current"); return { ok: false, error: "stop here" }; },
    generateImages: (m: any, c: any, o: any) => providers.at(-1).images[IMAGES_API].generateImages(m, c, o),
  } };
  await assert.rejects(tools.generate_image.execute("id", { prompt: "p" }, undefined, undefined, ctx), /stop here/);
  assert.deepEqual(used, ["current"]);
});

test("/image-model: a pick that cannot be saved puts the list back, and /models answers of the wrong shape are reported", async (t) => {
  const { handlers, commands, file } = await imageSession(t, { models: { "proxy/old-image": "images" } });
  const chats = [{ provider: "proxy", api: "anthropic-messages", baseUrl: "http://wrong.invalid" }, { provider: "proxy", api: "openai-completions", baseUrl: "http://proxy.invalid/v1" }];
  const notes: string[] = [];
  let shown: any;
  const ctx: any = {
    mode: "tui",
    modelRegistry: { getAvailableOfType: async () => chats, getModelsOfType: (type: string) => (type === "chat" ? chats : []), getApiKeyAndHeaders: async () => ({ ok: true }) },
    ui: { notify: (message: string) => notes.push(message), setStatus() {}, custom: async (factory: any) => { shown = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_c: string, text: string) => text }, undefined, () => {}); } },
  };
  await handlers.session_start({}, ctx);
  for (const [reply, expected] of [[() => new Response("null"), "unexpected response shape"], [() => new Response("{}", { status: 500 }), "HTTP 500"]] as const) {
    shown = undefined;
    globalThis.fetch = (async () => reply()) as typeof fetch;
    await commands["image-model"].handler("", ctx);
    assert.ok(shown.render(400).join(" ").replace(/\s+/g, " ").includes(`Not scanned: proxy: GET /models: ${expected}`));
  }
  shown = undefined;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [null, { id: "new-image" }, { id: 4 }] }))) as typeof fetch;
  await commands["image-model"].handler("", ctx);
  const plain = () => shown.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(plain(), /proxy\/new-image\s+off/);
  // The file breaks after the picker opened: the pick is refused with a message, and the row shows its saved value again.
  writeFileSync(file, "{ not json");
  const before = notes.length;
  shown.handleInput("\r");
  assert.ok(notes.length > before && /fix .* first/.test(notes.at(-1)!), notes.join("|"));
  assert.match(plain(), /proxy\/new-image\s+off/);
});

const gptModel = { ...model(IMAGES_API), id: "gpt-image-1" };

test("a gpt-image request omits response_format", () => {
  const request = buildRequest(gptModel, { input: [{ type: "text", text: "cat" }] });
  assert.equal("response_format" in request.body, false);
});

test("an edit asks for b64_json except from a gpt-image model, as a generation does", () => {
  const input = [{ type: "text" as const, text: "cat" }, red];
  for (const [id, expected] of [["dall-e-2", "b64_json"], ["gpt-image-1", undefined]] as const) {
    const request = buildRequest({ ...model(IMAGES_API), id }, { input });
    assert.equal(request.path, "/images/edits");
    assert.equal((request.body as any).response_format, expected, id);
  }
});

test("a reply that carries only image URLs fails naming that, not as an empty reply, and fetches nothing", async () => {
  const urls = { data: [{ url: "http://x/a.png" }] };
  assert.throws(() => parseResponse(model(IMAGES_API), urls), /image URL.*not fetched/);
  const calls: string[] = [];
  const reply = (async (url: string) => { calls.push(url); return new Response(JSON.stringify(urls)); }) as typeof fetch;
  const result = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, { fetch: reply });
  assert.match(result.errorMessage ?? "", /image URL/);
  assert.doesNotMatch(result.errorMessage ?? "", /returned no image/);
  assert.equal(calls.length, 1);
});

test("onPayload can change the request body, the usage is parsed, and a data URL is unwrapped", async () => {
  let sentBody: any;
  const res = await generateImages(
    gptModel,
    { input: [{ type: "text", text: "cat" }] },
    {
      onPayload: (payload) => ({ ...(payload as object), extra: 42 }),
      fetch: (async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({
          data: [{ b64_json: "data:image/webp;base64,UklGRgAAAABXRUJQ" }],
          usage: { input_tokens: 10, output_tokens: 50, total_tokens: 60 },
        }));
      }) as typeof fetch,
    },
  );
  assert.equal(sentBody.extra, 42);
  assert.equal(res.usage?.input, 10);
  assert.equal(res.usage?.output, 50);
  assert.deepEqual(res.output, [{ type: "image", mimeType: "image/webp", data: "UklGRgAAAABXRUJQ" }]);
});

test("a chat response with array content and a string image_url yields its text and image", () => {
  const blocks = parseResponse(model(CHAT_API), {
    choices: [{
      message: {
        content: [
          { type: "text", text: "caption" },
          { type: "image_url", image_url: "data:image/png;base64,iVBORw==" },
        ],
      },
    }],
  });
  assert.deepEqual(blocks, [
    { type: "text", text: "caption" },
    { type: "image", mimeType: "image/png", data: "iVBORw==" },
  ]);
});

test("a chat response with a choice error or a content filter throws", () => {
  assert.throws(() => parseResponse(model(CHAT_API), { choices: [{ error: { message: "blocked by policy" }, message: {} }] }), /blocked by policy/);
  assert.throws(() => parseResponse(model(CHAT_API), { choices: [{ finish_reason: "content_filter", message: { content: "" } }] }), /content_filter/);
});

test("readImage finds the file Pi's read would: @ is literal, file:// and Unicode spaces", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-img-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  writeFileSync(join(dir, "my cat.png"), pngBytes);
  writeFileSync(join(dir, "@dog.png"), pngBytes);
  assert.equal((await readImage(dir, "@dog.png")).mimeType, "image/png");
  assert.equal((await readImage(dir, "my\u00a0cat.png")).mimeType, "image/png");
  assert.equal((await readImage(dir, `file://${join(dir, "my cat.png")}`)).mimeType, "image/png");
});

test("readImage keeps a leading @ and prefers a name's own Unicode space to a plain one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-img-spell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]), Buffer.from(tag)]);
  const read = async (path: string) => Buffer.from((await readImage(dir, path)).data, "base64");
  mkdirSync(join(dir, "@assets"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "@assets", "logo.png"), png("at"));
  writeFileSync(join(dir, "assets", "logo.png"), png("bare"));
  writeFileSync(join(dir, "assets", "only.png"), png("only"));
  assert.deepEqual(await read("@assets/logo.png"), png("at"));
  await assert.rejects(readImage(dir, "@assets/only.png"), { code: "ENOENT" });

  writeFileSync(join(dir, "a\u00a0b.png"), png("nbsp"));
  assert.deepEqual(await read("a\u00a0b.png"), png("nbsp"));
  writeFileSync(join(dir, "a b.png"), png("plain"));
  assert.deepEqual(await read("a\u00a0b.png"), png("nbsp"));
  assert.deepEqual(await read("a\u3000b.png"), png("plain"));
});

test("generateImages and /image-model flatten control chars in upstream error snippets", async (t) => {
  const rawSnippet = "bad\u001b]0;pwn\u0007\n\u001b[31m\u202eupstream\r\nerror";
  const failed = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "x" }] }, {
    fetch: (async () => new Response(rawSnippet, { status: 502 })) as typeof fetch,
  });
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.errorMessage, "HTTP 502: bad upstream error");

  const { handlers, commands } = await imageSession(t, { models: { "proxy/old-image": "images" } });
  const chat = { provider: "proxy", api: "openai-completions", baseUrl: "http://proxy.invalid/v1" };
  let shown: any;
  let customOptions: any;
  const ctx: any = {
    mode: "tui",
    modelRegistry: { getAvailableOfType: async () => [chat], getModelsOfType: (type: string) => (type === "chat" ? [chat] : []), getApiKeyAndHeaders: async () => ({ ok: false, error: rawSnippet }) },
    ui: { notify() {}, setStatus() {}, custom: async (factory: any, options?: any) => { customOptions = options; shown = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_c: string, text: string) => text }, undefined, () => {}); } },
  };
  await handlers.session_start({}, ctx);
  await commands["image-model"].handler("", ctx);
  assert.deepEqual(customOptions?.blocked, { kind: "question", message: "Configure image models" });
  const screen = shown.render(400).join(" ").replace(/\s+/g, " ");
  assert.match(screen, /Not scanned: proxy: bad upstream error/);
  assert.doesNotMatch(screen, /\u001b\]0;pwn|\u202e/);
});

test("generate_image prunes at most once per session, cleans up dir on partial write failure, and session_shutdown clears registry", async (t) => {
  const { realpathSync } = await import("node:fs");
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fs = createRequire(import.meta.url)("node:fs");
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const origReaddir = fsp.readdir;
  const origWriteFileSync = fs.writeFileSync;
  const realTmp = realpathSync(tmpdir());
  let readdirCalls = 0;
  fsp.readdir = async (...args: any[]) => {
    if (args[0] === realTmp || args[0] === tmpdir()) readdirCalls++;
    return origReaddir(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.readdir = origReaddir; fs.writeFileSync = origWriteFileSync; syncBuiltinESMExports(); });

  const { tools, handlers, providers } = await imageSession(t, { models: { "proxy/m": "images" } });
  const img = { type: "image", mimeType: "image/png", data: Buffer.from("ok").toString("base64") };
  let answer: any = { stopReason: "stop", output: [img] };
  const chat = { provider: "proxy", api: "openai-completions", baseUrl: "http://proxy.invalid/v1" };
  const ctx: any = {
    cwd: tmpdir(),
    ui: { notify() {} },
    modelRegistry: {
      getModelOfType: () => ({ provider: "pi-image", id: "proxy/m" }),
      getModelsOfType: () => [chat],
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
      generateImages: async () => answer,
    },
  };
  await handlers.session_start({}, ctx);
  const first = await tools.generate_image.execute("1", { prompt: "a" }, undefined, undefined, ctx);
  const second = await tools.generate_image.execute("2", { prompt: "b" }, undefined, undefined, ctx);
  t.after(() => {
    rmSync(dirname(first.details.paths[0]), { recursive: true, force: true });
    rmSync(dirname(second.details.paths[0]), { recursive: true, force: true });
  });
  assert.equal(readdirCalls, 1, "pruneOldImageDirs ran once for the session");

  // Partial write failure removes the newly created temp directory.
  let writes = 0;
  let failedDir = "";
  fs.writeFileSync = (file: string, ...rest: any[]) => {
    if (String(file).includes("pi-image-")) {
      writes++;
      if (writes === 2) { failedDir = dirname(file); throw new Error("disk full"); }
    }
    return origWriteFileSync(file, ...rest);
  };
  syncBuiltinESMExports();
  answer = { stopReason: "stop", output: [img, img] };
  await assert.rejects(tools.generate_image.execute("3", { prompt: "c" }, undefined, undefined, ctx), /disk full/);
  assert.ok(failedDir, "captured failed temp dir");
  assert.equal(existsSync(failedDir), false, "partial temp dir was removed");

  // session_shutdown clears registry so subsequent generate() cannot reuse stale credentials.
  await handlers.session_shutdown({}, ctx);
  const afterShutdown = await providers.at(-1).images[IMAGES_API].generateImages({ ...model(IMAGES_API), id: "proxy/m" }, { input: [{ type: "text", text: "x" }] });
  assert.equal(afterShutdown.stopReason, "error");
  assert.match(afterShutdown.errorMessage ?? "", /no OpenAI-style chat model/);
});

test("sniff rejects APNG, headerless PNG, and JPEG-LS to match Pi's mime.js", () => {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const ihdr = chunk("IHDR", Buffer.alloc(13));
  const idat = chunk("IDAT", Buffer.alloc(1));
  const actl = chunk("acTL", Buffer.alloc(8));
  assert.equal(sniff(Buffer.concat([pngSig, ihdr, idat])), "image/png");
  assert.equal(sniff(Buffer.concat([pngSig, ihdr, actl, idat])), undefined, "APNG is rejected");
  assert.equal(sniff(pngSig), undefined, "PNG without IHDR is rejected");
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xf7])), undefined, "JPEG-LS is rejected");
});

test("extension factory registers saved image models during load before session_start", async (t) => {
  const { default: extension, PROVIDER } = await import("./index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-image-load-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "pi-image.json"), JSON.stringify({ models: { "proxy/gpt-image-1": "images" } }));
  const registered: [string, any][] = [];
  extension({
    on() {},
    registerTool() {},
    registerCommand() {},
    registerProvider: (name: string, cfg: any) => { registered.push([name, cfg]); },
    unregisterProvider() {},
  } as any);
  assert.equal(registered.length, 1);
  assert.equal(registered[0]![0], PROVIDER);
  assert.deepEqual(registered[0]![1].models.map((m: any) => m.id), ["proxy/gpt-image-1"]);
});

test("cached prompt tokens are counted as cache reads, not as input too", async () => {
  const usage = { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 40 };
  const res = await generateImages(model(IMAGES_API), { input: [{ type: "text", text: "cat" }] }, {
    fetch: (async () => new Response(JSON.stringify({ data: [{ b64_json: "UklGRgAAAABXRUJQ" }], usage }))) as typeof fetch,
  });
  assert.deepEqual([res.usage?.input, res.usage?.cacheRead, res.usage?.output, res.usage?.totalTokens], [20, 80, 40, 140]);
});

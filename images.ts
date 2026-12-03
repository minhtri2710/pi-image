import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AssistantImages, ImageModel, ImagesContext, ImagesOptions, ImagesOutputContent } from "@earendil-works/pi-ai";

/** Image models call `/images/generations` (or `/images/edits` with input images); chat models call `/chat/completions`. */
export const IMAGES_API = "pi-image-openai";
export const CHAT_API = "pi-image-chat";
export const CONFIG_FILE = "pi-image.json";

/** Which endpoint makes a saved model's images: `/images/*` or `/chat/completions`. */
export type Kind = "images" | "chat";
export const API_OF: Record<Kind, string> = { images: IMAGES_API, chat: CHAT_API };
/** Models picked in /image-model, keyed `provider/id`, and the one generate_image uses. */
export type Config = { model?: string; models: Record<string, Kind> };
/** A scan offers ids with common image model names; Gemini image models answer on chat. */
const IMAGE_ID = /image|imagen|dall-e|flux/i;
const kindOf = (id: string): Kind => (/gemini/i.test(id) ? "chat" : "images");
export const SCANNED_APIS = new Set(["openai-completions", "openai-responses"]);
const KEY = /^[^/\s]+\/\S+$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export const splitKey = (key: string) => {
  const slash = key.indexOf("/");
  return { provider: key.slice(0, slash), id: key.slice(slash + 1) };
};

/** `<agent dir>/pi-image.json`; a missing file is an empty config. */
export function readConfig(file: string): Config {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { models: {} };
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object`);
  const raw = parsed as { model?: unknown; models?: unknown };
  if (raw.models !== undefined && (!raw.models || typeof raw.models !== "object" || Array.isArray(raw.models))) throw new Error(`models in ${file} must be an object`);
  const models: Record<string, Kind> = {};
  for (const [key, kind] of Object.entries((raw.models ?? {}) as Record<string, unknown>)) {
    if (!KEY.test(key) || (kind !== "images" && kind !== "chat")) throw new Error(`models in ${file} must map "provider/id" to "images" or "chat"`);
    models[key] = kind;
  }
  if (raw.model !== undefined && (typeof raw.model !== "string" || !Object.hasOwn(models, raw.model))) throw new Error(`model in ${file} must be one of its models`);
  return { ...(typeof raw.model === "string" ? { model: raw.model } : {}), models };
}

/** Written beside the file and renamed over it, so a crash or a second Pi never leaves half a file. */
export function writeConfig(file: string, config: Config) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Providers a scan asks: with credentials and an OpenAI-style chat API, and no image models of their own. */
export function scanTargets(available: readonly { provider: string; api: string }[], withImages: ReadonlySet<string>) {
  return [...new Set(available.filter(({ provider, api }) => SCANNED_APIS.has(api) && !withImages.has(provider)).map(({ provider }) => provider))].sort();
}

/** The scan's image ids, plus the saved models, so a model the provider no longer lists can still be turned off. */
export function candidates(found: Record<string, readonly string[]>, config: Config): Record<string, Kind> {
  const all: Record<string, Kind> = {};
  for (const [provider, ids] of Object.entries(found)) for (const id of ids) {
    const key = `${provider}/${id}`;
    // A key readConfig would refuse is never offered: saving it would make the file unreadable.
    if (IMAGE_ID.test(id) && KEY.test(key) && !CONTROL.test(key)) all[key] = kindOf(id);
  }
  return Object.fromEntries(Object.entries({ ...all, ...config.models }).sort(([a], [b]) => a.localeCompare(b)));
}

export type Choice = "off" | "on" | "default";
export const choiceOf = (config: Config, key: string): Choice => {
  if (config.model === key) return "default";
  return Object.hasOwn(config.models, key) ? "on" : "off";
};

/** The config after one model is set to off, on or default. A new default demotes the old one to on; turning the default off unsets it. */
export function choose(config: Config, key: string, kind: Kind, choice: Choice): Config {
  const models = { ...config.models };
  if (choice === "off") delete models[key];
  else models[key] = kind;
  let model = config.model === key ? undefined : config.model;
  if (choice === "default") model = key;
  return { ...(model ? { model } : {}), models };
}

/** `/images` sizes: gpt-image takes three shapes, so an aspect ratio picks the nearest. An explicit `WxH` size wins. */
export function imagesSize(options?: ImagesOptions) {
  if (options?.size && /^\d+x\d+$/.test(options.size)) return options.size;
  const [w, h] = (options?.aspectRatio ?? "1:1").split(":").map(Number);
  if (!(w > 0 && h > 0) || w === h) return "1024x1024";
  return w > h ? "1536x1024" : "1024x1536";
}

const dataUrl = (block: { data: string; mimeType: string }) => `data:${block.mimeType};base64,${block.data}`;
/** `image/*` in lower case, which is what the file extension lookup expects; anything else is not an image. */
const imageMime = (value: unknown) => { const mime = typeof value === "string" ? value.toLowerCase() : ""; return /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : undefined; };
const fromDataUrl = (url: string): ImagesOutputContent | undefined => {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  const mimeType = match ? imageMime(match[1]) : undefined;
  return match && mimeType ? { type: "image", mimeType, data: match[2] } : undefined;
};

/** The request for one generation: endpoint path and JSON body. */
export function buildRequest(model: ImageModel<string>, context: ImagesContext, options?: ImagesOptions) {
  const prompt = context.input.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
  if (!prompt) throw new Error("An image prompt is required.");
  const images = context.input.filter((block) => block.type === "image");
  if (model.api === CHAT_API) {
    const config = { ...(options?.aspectRatio ? { aspect_ratio: options.aspectRatio } : {}), ...(options?.size && !/x/.test(options.size) ? { image_size: options.size } : {}) };
    return {
      path: "/chat/completions",
      body: {
        model: model.id,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...images.map((image) => ({ type: "image_url", image_url: { url: dataUrl(image) } }))] }],
        modalities: ["image", "text"],
        ...(Object.keys(config).length ? { image_config: config } : {}),
      },
    };
  }
  const body = { model: model.id, prompt, n: 1, size: imagesSize(options) };
  return images.length
    ? { path: "/images/edits", body: { ...body, images: images.map((image) => ({ image_url: dataUrl(image) })) } }
    : { path: "/images/generations", body: { ...body, response_format: "b64_json" } };
}

/** The response's images and text, in the shape `generateImages` returns. */
export function parseResponse(model: ImageModel<string>, body: unknown): ImagesOutputContent[] {
  const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  // The objects among a list's items: a provider's null or scalar entry is skipped, not thrown on.
  const records = (value: unknown) => Array.isArray(value) ? value.flatMap((item) => { const found = record(item); return found ? [found] : []; }) : [];
  const root = record(body);
  if (model.api === CHAT_API) {
    const message = records(root?.choices)[0]?.message;
    const parts = record(message) ?? {};
    const content = typeof parts.content === "string" ? parts.content.trim() : "";
    const text = content ? [{ type: "text" as const, text: content }] : [];
    const images = records(parts.images).flatMap((image) => { const url = record(image.image_url)?.url; const block = typeof url === "string" ? fromDataUrl(url) : undefined; return block ? [block] : []; });
    return [...text, ...images];
  }
  return records(root?.data).flatMap((item) => typeof item.b64_json === "string" && item.b64_json ? [{ type: "image" as const, data: item.b64_json, mimeType: imageMime(item.mime_type) ?? "image/png" }] : []);
}

const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;

/** Reads a response body up to `maxBytes`, aborting before allocating unbounded memory on oversized replies. */
export async function readBoundedText(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`response larger than ${Math.floor(maxBytes / (1024 * 1024))} MiB`);
  }
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response larger than ${Math.floor(maxBytes / (1024 * 1024))} MiB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/** One `generateImages` for both APIs. Never rejects: failures come back as `stopReason: "error"`. */
export async function generateImages(model: ImageModel<string>, context: ImagesContext, options?: ImagesOptions): Promise<AssistantImages> {
  const result: AssistantImages = { api: model.api, provider: model.provider, model: model.id, output: [], stopReason: "stop", timestamp: Date.now() };
  try {
    const request = buildRequest(model, context, options);
    const headers = new Headers({ "content-type": "application/json", ...(options?.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) });
    for (const [name, value] of Object.entries(options?.headers ?? {})) value === null ? headers.delete(name) : headers.set(name, value);
    // The timeout covers the connection and the body read: both go through this signal.
    const signal = options?.timeoutMs ? AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs)]) : options?.signal;
    const response = await (options?.fetch ?? fetch)(`${model.baseUrl.replace(/\/+$/, "")}${request.path}`, { method: "POST", headers, body: JSON.stringify(request.body), signal });
    await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);
    const text = await readBoundedText(response);
    let body: any;
    try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`); }
    if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    result.output = parseResponse(model, body);
    if (!result.output.some((block) => block.type === "image")) throw new Error(`${model.id} returned no image.`);
    return { ...result, ...(body?.id ? { responseId: body.id } : {}) };
  } catch (error) {
    return { ...result, stopReason: options?.signal?.aborted ? "aborted" : "error", errorMessage: error instanceof Error ? error.message : String(error) };
  }
}

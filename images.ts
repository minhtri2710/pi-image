import { readJsonObject, writeJsonAtomic } from "@minhtri2710/pi-durable-shared/config-file";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";
import type { AssistantImages, ImageModel, ImagesContext, ImagesOptions, ImagesOutputContent, Usage } from "@earendil-works/pi-ai";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";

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
/** A saved model key: provider/id with no whitespace. */
const isKey = (key: string) => !/\s/.test(key) && parseModel(key) !== undefined;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;


export const flattenError = (text: string) =>
  replaceControlCharacters(stripTerminalSequences(text).replace(/\p{Cf}/gu, "\u0000")).trim();

/** `<agent dir>/pi-image.json`; a missing file is an empty config. */
export function readConfig(file: string): Config {
  const parsed = readJsonObject(file);
  if (!parsed) return { models: {} };
  const raw = parsed as { model?: unknown; models?: unknown };
  if (raw.models !== undefined && (!raw.models || typeof raw.models !== "object" || Array.isArray(raw.models))) throw new Error(`models in ${file} must be an object`);
  const models: Record<string, Kind> = {};
  for (const [key, kind] of Object.entries((raw.models ?? {}) as Record<string, unknown>)) {
    if (!isKey(key) || (kind !== "images" && kind !== "chat")) throw new Error(`models in ${file} must map "provider/id" to "images" or "chat"`);
    models[key] = kind;
  }
  if (raw.model !== undefined && (typeof raw.model !== "string" || !Object.hasOwn(models, raw.model))) throw new Error(`model in ${file} must be one of its models`);
  return { ...(typeof raw.model === "string" ? { model: raw.model } : {}), models };
}

export const writeConfig = (file: string, config: Config) => writeJsonAtomic(file, config);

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
    if (IMAGE_ID.test(id) && isKey(key) && !CONTROL.test(key)) all[key] = kindOf(id);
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

/**
 * `/images` sizes: gpt-image takes three shapes, so an aspect ratio picks the nearest; dall-e-3 has its own two
 * non-square ones and dall-e-2 only the square. An explicit `WxH` size wins.
 */
export function imagesSize(options?: ImagesOptions, modelId = "") {
  if (options?.size && /^\d+x\d+$/.test(options.size)) return options.size;
  const [w, h] = (options?.aspectRatio ?? "1:1").split(":").map(Number);
  if (/^dall-e-2$/i.test(modelId) || !(w > 0 && h > 0) || w === h) return "1024x1024";
  if (/^dall-e-3$/i.test(modelId)) return w > h ? "1792x1024" : "1024x1792";
  return w > h ? "1536x1024" : "1024x1536";
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(data: Buffer): boolean {
  return data.length >= 16 && data.readUInt32BE(PNG_SIGNATURE.length) === 13 && data.subarray(12, 16).toString("latin1") === "IHDR";
}

function isAnimatedPng(data: Buffer): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= data.length) {
    const chunkLength = data.readUInt32BE(offset);
    const chunkType = data.subarray(offset + 4, offset + 8).toString("latin1");
    if (chunkType === "acTL") return true;
    if (chunkType === "IDAT") return false;
    const nextOffset = offset + 8 + chunkLength + 4;
    if (nextOffset <= offset || nextOffset > data.length) return false;
    offset = nextOffset;
  }
  return false;
}

/** The image type the bytes begin as, for the types a file or a reply may carry here; undefined for anything else. */
export const sniff = (data: Buffer) => {
  if (data.length >= PNG_SIGNATURE.length && data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return isPng(data) && !isAnimatedPng(data) ? "image/png" : undefined;
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return data[3] === 0xf7 ? undefined : "image/jpeg";
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (data.length >= 6 && /^GIF8[79]a/.test(data.subarray(0, 6).toString("latin1"))) return "image/gif";
  return undefined;
};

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
  // gpt-image always answers b64_json and refuses response_format; the others reply with a URL unless asked.
  const useResponseFormat = !/^gpt-image(?:-|$)/i.test(model.id);
  const body = { model: model.id, prompt, n: 1, size: imagesSize(options, model.id), ...(useResponseFormat ? { response_format: "b64_json" } : {}) };
  if (images.length) return { path: "/images/edits", body: { ...body, images: images.map((image) => ({ image_url: dataUrl(image) })) } };
  return { path: "/images/generations", body };
}

function parseUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const rec = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  const prompt = num(u.input_tokens) ?? num(u.prompt_tokens) ?? 0;
  const output = num(u.output_tokens) ?? num(u.completion_tokens) ?? 0;
  const cacheRead = num(rec(u.input_tokens_details)?.cached_tokens) ?? num(rec(u.prompt_tokens_details)?.cached_tokens) ?? 0;
  const imageOutput = num(rec(u.output_tokens_details)?.image_tokens);
  const totalTokens = num(u.total_tokens) ?? prompt + output;
  return {
    // The prompt total includes the cached tokens, which Pi adds on its own.
    input: Math.max(0, prompt - cacheRead),
    output,
    cacheRead,
    cacheWrite: 0,
    ...(imageOutput !== undefined ? { imageOutput } : {}),
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** The response's images and text, in the shape `generateImages` returns. */
export function parseResponse(model: ImageModel<string>, body: unknown): ImagesOutputContent[] {
  const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  // The objects among a list's items: a provider's null or scalar entry is skipped, not thrown on.
  const records = (value: unknown) => Array.isArray(value) ? value.flatMap((item) => { const found = record(item); return found ? [found] : []; }) : [];
  const root = record(body);
  if (model.api === CHAT_API) {
    const choice = records(root?.choices)[0];
    const choiceErr = record(choice?.error);
    if (choiceErr) throw new Error(typeof choiceErr.message === "string" ? choiceErr.message : JSON.stringify(choiceErr));
    const parts = record(choice?.message) ?? {};
    const out: ImagesOutputContent[] = [];
    const imageFromUrl = (rawUrl: unknown): ImagesOutputContent | undefined => {
      const url = typeof rawUrl === "string" ? rawUrl : record(rawUrl)?.url;
      return typeof url === "string" ? fromDataUrl(url) : undefined;
    };
    if (typeof parts.content === "string") {
      const trimmed = parts.content.trim();
      if (trimmed) out.push({ type: "text", text: trimmed });
    } else if (Array.isArray(parts.content)) {
      for (const item of parts.content) {
        const block = record(item);
        if (!block) continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          out.push({ type: "text", text: block.text.trim() });
        } else if (block.type === "image_url") {
          const img = imageFromUrl(block.image_url);
          if (img) out.push(img);
        } else if (block.type === "image" && typeof block.data === "string" && block.data) {
          out.push({ type: "image", data: block.data, mimeType: imageMime(block.mimeType ?? block.mime_type) ?? "image/png" });
        }
      }
    }
    for (const image of records(parts.images)) {
      const img = imageFromUrl(image.image_url);
      if (img) out.push(img);
    }
    if (!out.some((b) => b.type === "image") && typeof choice?.finish_reason === "string" && choice.finish_reason !== "stop") {
      throw new Error(`${model.id} stopped (${choice.finish_reason}) with no image.`);
    }
    return out;
  }
  const items = records(root?.data);
  const images = items.flatMap((item) => {
    if (typeof item.b64_json !== "string" || !item.b64_json) return [];
    if (item.b64_json.startsWith("data:")) {
      const parsed = fromDataUrl(item.b64_json);
      return parsed ? [parsed] : [];
    }
    return [{ type: "image" as const, data: item.b64_json, mimeType: imageMime(item.mime_type) ?? "image/png" }];
  });
  // Not fetched: a URL is a request to an address the provider chose.
  if (!images.length && items.some((item) => typeof item.url === "string" && item.url)) throw new Error(`${model.id} replied with an image URL, not b64_json; URL replies are not fetched.`);
  return images;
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
    const updatedPayload = await options?.onPayload?.(request.body, model);
    const payload = updatedPayload === undefined ? request.body : updatedPayload;
    const headers = new Headers({ "content-type": "application/json", ...(options?.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) });
    for (const [name, value] of Object.entries(options?.headers ?? {})) value === null ? headers.delete(name) : headers.set(name, value);
    // The timeout covers the connection and the body read: both go through this signal.
    const signal = options?.timeoutMs ? AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs)]) : options?.signal;
    const response = await (options?.fetch ?? fetch)(`${model.baseUrl.replace(/\/+$/, "")}${request.path}`, { method: "POST", headers, body: JSON.stringify(payload), signal });
    await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);
    const text = await readBoundedText(response);
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${response.status}: ${flattenError(text.slice(0, 300))}`); }
    const reply = body && typeof body === "object" ? body as { error?: { message?: unknown }; usage?: unknown; id?: unknown } : {};
    if (!response.ok) throw new Error(typeof reply.error?.message === "string" ? flattenError(reply.error.message) : `HTTP ${response.status}`);
    // Only what a viewer takes as an image is kept: the bytes decide the type, not the provider's label.
    result.output = parseResponse(model, body).map((block) => {
      if (block.type !== "image") return block;
      const actual = sniff(Buffer.from(block.data, "base64"));
      if (!actual) throw new Error(`${model.id} returned a file that is not a PNG, JPEG, WebP or GIF image.`);
      return { ...block, mimeType: actual };
    });
    const usage = parseUsage(reply.usage);
    if (!result.output.some((block) => block.type === "image")) throw new Error(`${model.id} returned no image.`);
    return { ...result, ...(usage ? { usage } : {}), ...(typeof reply.id === "string" && reply.id ? { responseId: reply.id } : {}) };
  } catch (error) {
    return { ...result, stopReason: options?.signal?.aborted ? "aborted" : "error", errorMessage: flattenError(error instanceof Error ? error.message : String(error)) };
  }
}

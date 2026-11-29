import { readFileSync, writeFileSync } from "node:fs";
import type { AssistantImages, ImageModel, ImagesContext, ImagesOptions, ImagesOutputContent } from "@earendil-works/pi-ai";

/** Image models call `/images/generations` (or `/images/edits` with input images); chat models call `/chat/completions`. */
export const IMAGES_API = "pi-image-openai";
export const CHAT_API = "pi-image-chat";
export const CONFIG_FILE = "pi-image.json";

/** How to find one provider's image models in its `/models` list. Both are case-insensitive regexes over model ids. */
export type ProviderSearch = { match: string; chat?: string };
export type Config = { model?: string; providers: Record<string, ProviderSearch> };
/** Used for every scanned provider the config does not list: common image model names; Gemini image models answer on chat. */
export const DEFAULT_SEARCH: ProviderSearch = { match: "image|imagen|dall-e|flux", chat: "gemini" };
const SCANNED_APIS = new Set(["openai-completions", "openai-responses"]);

/**
 * The providers to search and how: every listed one, plus each one with credentials and an OpenAI-style chat API,
 * unless it already has image models of its own. Listed ones report their errors; scanned ones fail quietly.
 */
export function scanTargets(available: readonly { provider: string; api: string }[], withImages: ReadonlySet<string>, config: Config) {
  const targets = new Map(Object.entries(config.providers).map(([provider, search]) => [provider, { search, listed: true }]));
  for (const { provider, api } of available) {
    if (!targets.has(provider) && SCANNED_APIS.has(api) && !withImages.has(provider)) targets.set(provider, { search: DEFAULT_SEARCH, listed: false });
  }
  return targets;
}

/** `<agent dir>/pi-image.json`; a missing file is an empty config. */
export function readConfig(file: string): Config {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} };
    throw error;
  }
  const raw = JSON.parse(text) as { model?: unknown; providers?: unknown };
  if (raw.model !== undefined && (typeof raw.model !== "string" || !/^[^/\s]+\/\S+$/.test(raw.model))) throw new Error(`model in ${file} must be "provider/id"`);
  const providers: Record<string, ProviderSearch> = {};
  for (const [id, search] of Object.entries((raw.providers ?? {}) as Record<string, { match?: unknown; chat?: unknown }>)) {
    for (const key of ["match", "chat"] as const) {
      const value = search?.[key];
      if (value === undefined && key === "chat") continue;
      if (typeof value !== "string") throw new Error(`providers.${id}.${key} in ${file} must be a regex string`);
      new RegExp(value, "i");
    }
    providers[id] = { match: search.match as string, ...(typeof search.chat === "string" ? { chat: search.chat } : {}) };
  }
  return { ...(typeof raw.model === "string" ? { model: raw.model } : {}), providers };
}

/** Rewrites `model` only, keeping the rest of the file as the user wrote it. */
export function writeModel(file: string, model: string) {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  writeFileSync(file, `${JSON.stringify({ ...raw, model }, null, 2)}\n`);
}

/** The ids that match the provider's search, each with the API that generates it. */
export function pickImageModels(ids: readonly string[], search: ProviderSearch) {
  const match = new RegExp(search.match, "i");
  const chat = search.chat ? new RegExp(search.chat, "i") : undefined;
  return ids.filter((id) => match.test(id)).sort().map((id) => ({ id, api: chat?.test(id) ? CHAT_API : IMAGES_API }));
}

/** `/images` sizes: gpt-image takes three shapes, so an aspect ratio picks the nearest. An explicit `WxH` size wins. */
export function imagesSize(options?: ImagesOptions) {
  if (options?.size && /^\d+x\d+$/.test(options.size)) return options.size;
  const [w, h] = (options?.aspectRatio ?? "1:1").split(":").map(Number);
  if (!(w > 0 && h > 0) || w === h) return "1024x1024";
  return w > h ? "1536x1024" : "1024x1536";
}

const dataUrl = (block: { data: string; mimeType: string }) => `data:${block.mimeType};base64,${block.data}`;
const fromDataUrl = (url: string): ImagesOutputContent | undefined => {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  return match ? { type: "image", mimeType: match[1], data: match[2] } : undefined;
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
export function parseResponse(model: ImageModel<string>, body: any): ImagesOutputContent[] {
  if (model.api === CHAT_API) {
    const message = body?.choices?.[0]?.message ?? {};
    const text = typeof message.content === "string" && message.content.trim() ? [{ type: "text" as const, text: message.content.trim() }] : [];
    const images = ((message.images ?? []) as Array<{ image_url?: { url?: string } }>).map((image) => fromDataUrl(image.image_url?.url ?? "")).filter((block) => block !== undefined);
    return [...text, ...images];
  }
  return ((body?.data ?? []) as Array<{ b64_json?: string; mime_type?: string }>)
    .filter((item) => typeof item.b64_json === "string")
    .map((item) => ({ type: "image", data: item.b64_json!, mimeType: item.mime_type ?? "image/png" }));
}

/** One `generateImages` for both APIs. Never rejects: failures come back as `stopReason: "error"`. */
export async function generateImages(model: ImageModel<string>, context: ImagesContext, options?: ImagesOptions): Promise<AssistantImages> {
  const result: AssistantImages = { api: model.api, provider: model.provider, model: model.id, output: [], stopReason: "stop", timestamp: Date.now() };
  try {
    const request = buildRequest(model, context, options);
    const headers = new Headers({ "content-type": "application/json", ...(options?.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) });
    for (const [name, value] of Object.entries(options?.headers ?? {})) value === null ? headers.delete(name) : headers.set(name, value);
    const response = await (options?.fetch ?? fetch)(`${model.baseUrl.replace(/\/+$/, "")}${request.path}`, { method: "POST", headers, body: JSON.stringify(request.body), signal: options?.signal });
    await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);
    const text = await response.text();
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

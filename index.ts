import { constants as fsConstants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";
import { readPaths } from "@minhtri2710/pi-durable-shared/tool-paths";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { ImageContent, ImageModel, ImagesContext, ImagesOptions } from "@earendil-works/pi-ai";
import { DynamicBorder, getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  API_OF,
  CHAT_API,
  CONFIG_FILE,
  IMAGES_API,
  SCANNED_APIS,
  candidates,
  choiceOf,
  choose,
  flattenError,
  generateImages,
  readBoundedText,
  sniff,
  readConfig,
  scanTargets,
  writeConfig,
  type Choice,
  type Config,
  type Kind
} from "./images.ts";

/** The image types handled here, with the file extensions each goes by (the first names a saved file); a new type is added once. */
const TYPES: Record<string, readonly string[]> = { "image/png": ["png"], "image/jpeg": ["jpg", "jpeg"], "image/webp": ["webp"], "image/gif": ["gif"] };
const MIME = Object.fromEntries(Object.entries(TYPES).flatMap(([mime, exts]) => exts.map((ext) => [`.${ext}`, mime])));
const extForMime = (mime: string) => TYPES[mime.toLowerCase()]?.[0] ?? "png";
const configFile = () => join(getAgentDir(), CONFIG_FILE);

const MAX_INPUT = 20 * 1024 * 1024;
const MAX_INPUT_IMAGES = 16;
const MAX_MODELS_BYTES = 8 * 1024 * 1024;
const IMAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const TEMP_DIR_NAME = /^pi-image-[A-Za-z0-9_-]{6,}$/;
const OUTPUT_FILE_NAME = /^\d+\.(?:png|jpg|webp|gif)$/;

/**
 * Removes `pi-image-*` temp directories older than `retentionMs` inside `root`, only when the directory is a real
 * direct child of `root` and contains only regular generated image files (`1.png`, ...); never follows symlinks.
 */
export async function pruneOldImageDirs(root = tmpdir(), retentionMs = IMAGE_RETENTION_MS) {
  const realRoot = await realpath(root);
  const cutoff = Date.now() - retentionMs;
  const uid = process.getuid?.();
  for (const name of await readdir(realRoot)) {
    if (!TEMP_DIR_NAME.test(name)) continue;
    const dir = join(realRoot, name);
    let info;
    try { info = await lstat(dir); } catch { continue; }
    // /tmp is shared: only a private directory of this user is ours to empty.
    if (info.isSymbolicLink() || !info.isDirectory() || info.mtimeMs >= cutoff || (uid !== undefined && info.uid !== uid) || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) continue;
    let entries: string[];
    try { entries = await readdir(dir); } catch { continue; }
    const files: string[] = [];
    let safe = true;
    for (const entry of entries) {
      if (!OUTPUT_FILE_NAME.test(entry)) { safe = false; break; }
      const file = join(dir, entry);
      let fileInfo;
      try { fileInfo = await lstat(file); } catch { safe = false; break; }
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) { safe = false; break; }
      files.push(file);
    }
    if (!safe) continue;
    try {
      for (const file of files) await unlink(file);
      await rmdir(dir);
    } catch {
      // Best effort: never block image generation on temp cleanup.
    }
  }
}
/** The file Pi's read would open: the first of its spellings that names an entry, else the path as written. */
async function findAsRead(cwd: string, path: string) {
  const places = readPaths(path, cwd);
  for (const place of places) {
    try {
      await lstat(place);
      return place;
    } catch (error) {
      // Only absence moves on; any other failure is left for open() to report.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return place;
    }
  }
  return places[0];
}

/** An input image: a regular file (not a pipe that would block), at most 20 MiB, whose bytes start like the image its name says. */
export async function readImage(cwd: string, path: string): Promise<ImageContent> {
  const file = await findAsRead(cwd, path);
  const mimeType = MIME[extname(file).toLowerCase()];
  if (!mimeType) throw new Error(`${path}: not a png, jpg, webp or gif file`);
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  let data: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path}: not a regular file`);
    if (info.size > MAX_INPUT) throw new Error(`${path}: larger than 20 MiB`);
    // Read to the limit and no further: a file that grows, or reports size 0, cannot fill memory.
    const scratch = Buffer.allocUnsafe(64 * 1024);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { bytesRead: read } = await handle.read(scratch, 0, scratch.length, null);
      if (!read) break;
      total += read;
      if (total > MAX_INPUT) throw new Error(`${path}: larger than 20 MiB`);
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    data = Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
  if (sniff(data) !== mimeType) throw new Error(`${path}: its contents are not ${mimeType}`);
  return { type: "image", mimeType, data: data.toString("base64") };
}

/** The provider's chat model that speaks the OpenAI-style API this package calls; a multi-protocol provider may list others first. */
const sourceChat = (registry: ExtensionContext["modelRegistry"], provider: string) => registry.getModelsOfType("chat", provider).find((model) => SCANNED_APIS.has(model.api));

/** The ids a provider's `/models` lists, with the provider's own credentials. */
async function listModelIds(ctx: ExtensionContext, provider: string, signal: AbortSignal) {
  const chat = sourceChat(ctx.modelRegistry, provider);
  if (!chat) throw new Error(`provider ${provider} has no OpenAI-style chat model to take its base URL and credentials from`);
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(chat);
  if (!auth.ok) throw new Error(auth.error);
  const headers = new Headers(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {});
  for (const [name, value] of Object.entries(auth.headers ?? {})) value === null ? headers.delete(name) : headers.set(name, value);
  const baseUrl = auth.baseUrl ?? chat.baseUrl;
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, { headers, signal });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`GET /models: HTTP ${response.status}`); }
  const body: unknown = JSON.parse(await readBoundedText(response, MAX_MODELS_BYTES));
  const models = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(models)) throw new Error("GET /models: unexpected response shape");
  return models.flatMap((model) => (model && typeof model === "object" && typeof (model as { id?: unknown }).id === "string" ? [(model as { id: string }).id] : []));
}

/** Each provider's image ids, asked in parallel; a provider that fails is reported and left out. */
async function scan(ctx: ExtensionContext) {
  const available = await ctx.modelRegistry.getAvailableOfType("chat");
  const withImages = new Set(ctx.modelRegistry.getModelsOfType("image").map((model) => model.provider));
  const found: Record<string, string[]> = {};
  const failed: string[] = [];
  await Promise.all(scanTargets(available, withImages).map(async (provider) => {
    try { found[provider] = await listModelIds(ctx, provider, AbortSignal.timeout(10_000)); } catch (error) { failed.push(`${provider}: ${flattenError((error as Error).message)}`); }
  }));
  return { found, failed };
}

/** /image-model: the scan's image models, each off, on (registered in Pi) or default (what generate_image uses). Framed like /settings. */
class ImageModelView {
  private border: DynamicBorder;
  private list: SettingsList;
  private hint: string;
  constructor(hint: string, items: Record<string, Kind>, config: Config, rows: number, border: (text: string) => string, onChange: (key: string, kind: Kind, choice: Choice) => void, done: () => void) {
    this.border = new DynamicBorder(border);
    this.hint = hint;
    const entries = Object.entries(items).map(([key, kind]) => ({
      id: key,
      label: key,
      description: kind === "chat" ? "Answers on /chat/completions" : "Answers on /images/generations and /images/edits",
      currentValue: choiceOf(config, key),
      values: ["off", "on", "default"]
    }));
    this.list = new SettingsList(entries, Math.max(5, Math.min(entries.length, rows - 8)), getSettingsListTheme(), (key, value) => onChange(key, items[key], value as Choice), done, { enableSearch: true });
  }
  /** After a change: a new default demotes the old one. */
  show(config: Config, keys: readonly string[]) { for (const key of keys) this.list.updateValue(key, choiceOf(config, key)); }
  handleInput(data: string) { this.list.handleInput(data); }
  render(width: number) {
    const [line] = this.border.render(width);
    return [line, truncateToWidth("Image models", width), ...wrapTextWithAnsi(this.hint, width), "", ...this.list.render(width), line];
  }
  invalidate() { this.list.invalidate(); }
}

/** Saved models are listed under this provider, keyed `source/id`, so pi-image never replaces or drops a real provider's registration. */
export const PROVIDER = "pi-image";

export default function (pi: ExtensionAPI) {
  let config: Config = { models: {} };
  /** The latest session's registry: each generation takes the source provider's credentials from it at request time. */
  let registry: ExtensionContext["modelRegistry"] | undefined;
  let pruneTask: Promise<void> | undefined;

  /** One generation with the source provider's base URL, key and headers, resolved now so a changed key or URL is used. */
  async function generate(model: ImageModel<string>, context: ImagesContext, options?: ImagesOptions) {
    const parsed = parseModel(model.id);
    if (!parsed)
      return {
        api: model.api,
        provider: model.provider,
        model: model.id,
        output: [],
        stopReason: "error" as const,
        timestamp: Date.now(),
        errorMessage: `image model ${model.id} is not named source/id; pick it again with /image-model`
      };
    const { provider, modelId: id } = parsed;
    const chat = registry ? sourceChat(registry, provider) : undefined;
    const auth = chat ? await registry!.getApiKeyAndHeaders(chat) : undefined;
    if (!chat || !auth?.ok)
      return {
        api: model.api,
        provider: model.provider,
        model: model.id,
        output: [],
        stopReason: "error" as const,
        timestamp: Date.now(),
        errorMessage: !chat
          ? `provider ${provider} has no OpenAI-style chat model to take its credentials from`
          : (auth as { error: string }).error
      };
    // The caller's headers win over the provider's; the result keeps the `<source>/` prefix the model is registered under.
    return { ...await generateImages({ ...model, id, baseUrl: auth.baseUrl ?? chat.baseUrl }, context, { ...options, apiKey: auth.apiKey, headers: { ...auth.headers, ...options?.headers } }), model: model.id };
  }

  /** Lists the saved models under the pi-image provider; none saved removes it. No network: the scan is only in /image-model. */
  function apply() {
    const saved = Object.entries(config.models);
    if (!saved.length) { pi.unregisterProvider(PROVIDER); return; }
    pi.registerProvider(PROVIDER, {
      name: "pi-image",
      // The real credentials come from each model's source provider in generate(); this one only marks the provider configured.
      apiKey: "pi-image",
      models: saved.map(([key, kind]) => ({
        type: "image" as const,
        id: key,
        name: key,
        api: API_OF[kind],
        baseUrl: "http://pi-image.invalid",
        input: ["text" as const, "image" as const],
        output: (kind === "chat" ? ["text", "image"] : ["image"]) as ("text" | "image")[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      })),
      images: { [IMAGES_API]: { generateImages: generate }, [CHAT_API]: { generateImages: generate } },
    });
  }

  // Queue saved models at extension load so ModelRuntime sees them before session_start (other extensions' session_start handlers and pre-bind SDK callers).
  try { config = readConfig(configFile()); } catch { config = { models: {} }; }
  if (Object.keys(config.models).length) apply();

  pi.on("session_start", async (_event, ctx) => {
    registry = ctx.modelRegistry;
    pruneTask = undefined;
    try { config = readConfig(configFile()); } catch (error) { config = { models: {} }; ctx.ui.notify(`pi-image: ${flattenError((error as Error).message)}`, "error"); }
    apply();
  });

  pi.on("session_shutdown", () => {
    registry = undefined;
    pruneTask = undefined;
  });

  /** Rereads pi-image.json, so an edit made since session_start is neither lost nor kept as an old error. */
  function reload(ctx: ExtensionContext) {
    try { config = readConfig(configFile()); return true; } catch (error) {
      ctx.ui.notify(`pi-image: fix ${configFile()} first, so picks do not overwrite it: ${flattenError((error as Error).message)}`, "error");
      return false;
    }
  }

  /** The default image model, else the first saved one. */
  function imageModel(ctx: ExtensionContext) {
    const key = config.model ?? Object.keys(config.models)[0];
    if (!key) throw new Error("no image model is saved; the user picks one with /image-model");
    const model = ctx.modelRegistry.getModelOfType("image", PROVIDER, key);
    if (!model) throw new Error(`image model ${key} is not registered; the user can pick another with /image-model`);
    return model;
  }

  pi.registerTool({
    name: "generate_image",
    label: "Generate Image",
    description: "Generate an image from a prompt, or edit and combine input images, with the image model set by /image-model. The images are saved to files and returned.",
    promptSnippet: "Generate or edit images",
    promptGuidelines: [
      "Use generate_image when the user asks for a picture, illustration, icon, mockup, or an edit of an image file.",
      "Write one detailed prompt: subject, style, composition, lighting. With several input images, say what each one is for (\"image 1: the layout; image 2: the colors\").",
      "For text inside the image, ask for short, sharp, correctly spelled text.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "What to generate, or how to change the input images" }),
      images: Type.Optional(Type.Array(Type.String(), { maxItems: MAX_INPUT_IMAGES, description: "Paths of input images to edit or use as references (png, jpg, webp, gif)" })),
      aspectRatio: Type.Optional(Type.String({ description: "For example 1:1, 16:9, 9:16, 4:3" })),
      size: Type.Optional(Type.String({ description: "1K, 2K, 4K, or WxH such as 1536x1024; supported values depend on the model" })),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const model = imageModel(ctx);
      const inputPaths = params.images ?? [];
      if (inputPaths.length > MAX_INPUT_IMAGES) throw new Error(`at most ${MAX_INPUT_IMAGES} input images are allowed`);
      const inputs = await Promise.all(inputPaths.map((path) => readImage(ctx.cwd, path)));
      // generate() takes the source provider's credentials from this call's registry, not an earlier session's.
      registry = ctx.modelRegistry;
      const result = await ctx.modelRegistry.generateImages(model, { input: [{ type: "text", text: params.prompt }, ...inputs] }, { signal, aspectRatio: params.aspectRatio, size: params.size });
      if (result.usage) {
        try { pi.appendUsage({ kind: "image", provider: result.provider ?? model.provider, model: result.model ?? model.id, usage: result.usage }); } catch {}
      }
      if (result.stopReason !== "stop") throw new Error(`${model.provider}/${model.id}: ${flattenError(result.errorMessage ?? result.stopReason)}`);
      const images = result.output.filter((block) => block.type === "image");
      // Best effort, at most once per session: remove week-old pi-image-* temp directories left by earlier runs.
      await (pruneTask ??= pruneOldImageDirs().catch(() => {}));
      // A private directory per call: names never clash between parallel calls, and no one else can read or swap them.
      const dir = images.length ? mkdtempSync(join(tmpdir(), "pi-image-")) : "";
      const paths: string[] = [];
      try {
        for (const [index, image] of images.entries()) {
          const path = join(dir, `${index + 1}.${extForMime(image.mimeType)}`);
          writeFileSync(path, Buffer.from(image.data, "base64"), { flag: "wx", mode: 0o600 });
          paths.push(path);
        }
      } catch (error) {
        if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
        throw error;
      }
      const text = result.output.flatMap((block) => (block.type === "text" ? [block.text] : []));
      return {
        content: [{ type: "text" as const, text: [`${model.provider}/${model.id} made ${paths.length} image(s): ${paths.join(", ")}`, ...text].join("\n") }, ...images],
        details: { model: `${model.provider}/${model.id}`, paths },
      };
    },
  });

  pi.registerCommand("image-model", {
    description: "Scan providers for image models and pick the ones generate_image uses",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/image-model needs interactive Pi", "warning"); return; }
      if (!reload(ctx)) return;
      // A status, not a notice: it is cleared once the scan ends, so no stale line stays in the chat.
      ctx.ui.setStatus("pi-image", "scanning image models...");
      const { found, failed } = await scan(ctx).finally(() => ctx.ui.setStatus("pi-image", undefined));
      if (!reload(ctx)) return;
      apply();
      const items = candidates(found, config);
      if (!Object.keys(items).length) { ctx.ui.notify(`No image model found.${failed.length ? ` ${flattenError(failed.join("; "))}` : ""}`, "warning"); return; }
      const hint = `Saved to ${configFile()}. on: registered in Pi, for codemode's models.generateImages; default: what generate_image uses (else the first on).${failed.length ? ` Not scanned: ${flattenError(failed.join("; "))}` : ""}`;
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        const view: ImageModelView = new ImageModelView(hint, items, config, tui.terminal?.rows ?? 24, (text) => theme.fg("border", text), (key, kind, choice) => {
          if (!reload(ctx)) { view.show(config, Object.keys(items)); tui.requestRender(); return; }
          const before = config;
          config = choose(config, key, kind, choice);
          try { writeConfig(configFile(), config); } catch (error) { config = before; ctx.ui.notify(`pi-image: ${flattenError((error as Error).message)}`, "error"); }
          apply();
          view.show(config, Object.keys(items));
          tui.requestRender();
        }, () => done());
        return view;
      }, { blocked: { kind: "question", message: "Configure image models" } });
    },
  });
}

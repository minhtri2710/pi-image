import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { DynamicBorder, getAgentDir, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { API_OF, CHAT_API, CONFIG_FILE, IMAGES_API, candidates, choiceOf, choose, generateImages, readConfig, scanTargets, splitKey, writeConfig, type Choice, type Config, type Kind } from "./images.ts";

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const configFile = () => join(getAgentDir(), CONFIG_FILE);

/** The ids a provider's `/models` lists, with the provider's own credentials. */
async function listModelIds(ctx: ExtensionContext, provider: string, signal: AbortSignal) {
  const chat = ctx.modelRegistry.getModelsOfType("chat", provider)[0];
  if (!chat) throw new Error(`provider ${provider} has no chat model to take its base URL and credentials from`);
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(chat);
  if (!auth.ok) throw new Error(auth.error);
  const headers = new Headers(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {});
  for (const [name, value] of Object.entries(auth.headers ?? {})) value === null ? headers.delete(name) : headers.set(name, value);
  const baseUrl = auth.baseUrl ?? chat.baseUrl;
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, { headers, signal });
  if (!response.ok) throw new Error(`GET /models: HTTP ${response.status}`);
  const ids = ((await response.json()) as { data?: Array<{ id?: unknown }> }).data?.flatMap((model) => (typeof model.id === "string" ? [model.id] : [])) ?? [];
  return ids;
}

/** Each provider's image ids, asked in parallel; a provider that fails is reported and left out. */
async function scan(ctx: ExtensionContext) {
  const available = await ctx.modelRegistry.getAvailableOfType("chat");
  // Our own registrations do not count as a provider's own image models.
  const withImages = new Set(ctx.modelRegistry.getModelsOfType("image").filter((model) => model.api !== IMAGES_API && model.api !== CHAT_API).map((model) => model.provider));
  const found: Record<string, string[]> = {};
  const failed: string[] = [];
  await Promise.all(scanTargets(available, withImages).map(async (provider) => {
    try { found[provider] = await listModelIds(ctx, provider, AbortSignal.timeout(10_000)); } catch (error) { failed.push(`${provider}: ${(error as Error).message}`); }
  }));
  return { found, failed };
}

/** /image-model: the scan's image models, each off, on (registered in Pi) or default (what generate_image uses). Framed like /settings. */
class ImageModelView {
  private border: DynamicBorder;
  private list: SettingsList;
  constructor(private hint: string, items: Record<string, Kind>, config: Config, rows: number, border: (text: string) => string, onChange: (key: string, kind: Kind, choice: Choice) => void, done: () => void) {
    this.border = new DynamicBorder(border);
    const entries = Object.entries(items).map(([key, kind]) => ({ id: key, label: key, description: kind === "chat" ? "Answers on /chat/completions" : "Answers on /images/generations and /images/edits", currentValue: choiceOf(config, key), values: ["off", "on", "default"] }));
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

export default function (pi: ExtensionAPI) {
  let config: Config = { models: {} };
  /** Providers we registered image models for, so one whose models are all turned off gets its own list back. */
  const registered = new Set<string>();

  /** Registers the saved models next to each provider's chat models. No network: the scan is only in /image-model. */
  function apply(ctx: ExtensionContext) {
    const byProvider = new Map<string, [string, Kind][]>();
    for (const [key, kind] of Object.entries(config.models)) {
      const { provider, id } = splitKey(key);
      byProvider.set(provider, [...(byProvider.get(provider) ?? []), [id, kind]]);
    }
    for (const provider of new Set([...registered, ...byProvider.keys()])) {
      // Drop the last registration first, so the chat models passed back are models.json's and the built-ins' as they are now.
      pi.unregisterProvider(provider);
      registered.delete(provider);
      const saved = byProvider.get(provider);
      if (!saved) continue;
      const chat = ctx.modelRegistry.getModelsOfType("chat", provider);
      if (!chat.length) { ctx.ui.notify(`pi-image: provider ${provider} is gone; its saved image models are skipped`, "warning"); continue; }
      // A provider's `models` replaces its whole list, so its chat models are passed back with the image models.
      pi.registerProvider(provider, {
        models: [
          ...(chat as never[]),
          ...saved.map(([id, kind]) => ({ type: "image" as const, id, name: id, api: API_OF[kind], baseUrl: chat[0].baseUrl, input: ["text" as const, "image" as const], output: (kind === "chat" ? ["text", "image"] : ["image"]) as ("text" | "image")[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
        ],
        images: { [IMAGES_API]: { generateImages }, [CHAT_API]: { generateImages } },
      });
      registered.add(provider);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    registered.clear();
    try { config = readConfig(configFile()); } catch (error) { config = { models: {} }; ctx.ui.notify(`pi-image: ${(error as Error).message}`, "error"); return; }
    apply(ctx);
  });

  /** The default image model, else the first saved one. */
  function imageModel(ctx: ExtensionContext) {
    const key = config.model ?? Object.keys(config.models)[0];
    if (!key) throw new Error("no image model is saved; the user picks one with /image-model");
    const { provider, id } = splitKey(key);
    const model = ctx.modelRegistry.getModelOfType("image", provider, id);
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
      images: Type.Optional(Type.Array(Type.String(), { description: "Paths of input images to edit or use as references (png, jpg, webp, gif)" })),
      aspectRatio: Type.Optional(Type.String({ description: "For example 1:1, 16:9, 9:16, 4:3" })),
      size: Type.Optional(Type.String({ description: "1K, 2K, 4K, or WxH such as 1536x1024; supported values depend on the model" })),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const model = imageModel(ctx);
      const inputs: ImageContent[] = (params.images ?? []).map((path) => {
        const file = resolve(ctx.cwd, path);
        const mimeType = MIME[extname(file).toLowerCase()];
        if (!mimeType) throw new Error(`${path}: not a png, jpg, webp or gif file`);
        return { type: "image", mimeType, data: readFileSync(file).toString("base64") };
      });
      const result = await ctx.modelRegistry.generateImages(model, { input: [{ type: "text", text: params.prompt }, ...inputs] }, { signal, aspectRatio: params.aspectRatio, size: params.size });
      if (result.stopReason !== "stop") throw new Error(`${model.provider}/${model.id}: ${result.errorMessage ?? result.stopReason}`);
      const stamp = Date.now();
      const images = result.output.filter((block) => block.type === "image");
      const paths = images.map((image, index) => {
        const path = join(tmpdir(), `pi-image-${stamp}-${index + 1}.${EXT[image.mimeType] ?? "png"}`);
        writeFileSync(path, Buffer.from(image.data, "base64"));
        return path;
      });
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
      ctx.ui.notify("Scanning providers for image models...", "info");
      const { found, failed } = await scan(ctx);
      const items = candidates(found, config);
      if (!Object.keys(items).length) { ctx.ui.notify(`No image model found.${failed.length ? ` ${failed.join("; ")}` : ""}`, "warning"); return; }
      const hint = `Saved to ${configFile()}. on: registered in Pi, for codemode's models.generateImages; default: what generate_image uses (else the first on).${failed.length ? ` Not scanned: ${failed.join("; ")}` : ""}`;
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        const view: ImageModelView = new ImageModelView(hint, items, config, tui.terminal?.rows ?? 24, (text) => theme.fg("border", text), (key, kind, choice) => {
          const before = config;
          config = choose(config, key, kind, choice);
          try { writeConfig(configFile(), config); apply(ctx); } catch (error) { config = before; ctx.ui.notify(`pi-image: ${(error as Error).message}`, "error"); }
          view.show(config, Object.keys(items));
          tui.requestRender();
        }, () => done());
        return view;
      });
    },
  });
}

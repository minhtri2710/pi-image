import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CHAT_API, CONFIG_FILE, IMAGES_API, generateImages, pickImageModels, readConfig, scanTargets, writeModel, type Config } from "./images.ts";

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const configFile = () => join(getAgentDir(), CONFIG_FILE);

/** The ids a provider's `/models` lists, with the provider's own credentials, and the base URL that served them. */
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
  return { baseUrl, ids };
}

export default function (pi: ExtensionAPI) {
  let config: Config = { providers: {} };
  // The scan runs in the background so a provider that does not answer cannot hold up startup; the tool and command wait for it.
  let scanned: Promise<void> = Promise.resolve();

  /** Adds each searched provider's image models next to its chat models; one failing provider leaves the others. */
  async function discover(ctx: ExtensionContext) {
    const available = await ctx.modelRegistry.getAvailableOfType("chat");
    // Our own registrations from an earlier session do not count as the provider's own image models.
    const withImages = new Set(ctx.modelRegistry.getModelsOfType("image").filter((model) => model.api !== IMAGES_API && model.api !== CHAT_API).map((model) => model.provider));
    await Promise.all([...scanTargets(available, withImages, config)].map(async ([provider, { search, listed }]) => {
      // Drop the last registration first, so the chat models passed back are models.json's and the built-ins' as they are now.
      pi.unregisterProvider(provider);
      try {
        const { baseUrl, ids } = await listModelIds(ctx, provider, AbortSignal.timeout(10_000));
        const images = pickImageModels(ids, search);
        if (!images.length) { if (listed) ctx.ui.notify(`pi-image: no model of ${provider} matches /${search.match}/i`, "warning"); return; }
        // A provider's `models` replaces its whole list, so the chat models it has are passed back with the image models.
        const chat = ctx.modelRegistry.getModelsOfType("chat", provider);
        pi.registerProvider(provider, {
          models: [
            ...(chat as never[]),
            ...images.map(({ id, api }) => ({ type: "image" as const, id, name: id, api, baseUrl, input: ["text" as const, "image" as const], output: (api === CHAT_API ? ["text", "image"] : ["image"]) as ("text" | "image")[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
          ],
          images: { [IMAGES_API]: { generateImages }, [CHAT_API]: { generateImages } },
        });
      } catch (error) {
        if (listed) ctx.ui.notify(`pi-image: ${provider}: ${(error as Error).message}`, "warning");
      }
    }));
  }

  pi.on("session_start", async (_event, ctx) => {
    try { config = readConfig(configFile()); } catch (error) { config = { providers: {} }; ctx.ui.notify(`pi-image: ${(error as Error).message}`, "error"); return; }
    scanned = discover(ctx).catch((error) => ctx.ui.notify(`pi-image: ${(error as Error).message}`, "warning"));
  });

  /** The configured image model, else the first available one. */
  async function imageModel(ctx: ExtensionContext, signal?: AbortSignal) {
    await scanned;
    if (config.model) {
      const [provider, ...rest] = config.model.split("/");
      const model = ctx.modelRegistry.getModelOfType("image", provider, rest.join("/"));
      if (!model) throw new Error(`image model ${config.model} is not known; run /image-model to pick one`);
      return model;
    }
    const model = (await ctx.modelRegistry.getAvailableOfType("image", undefined, { signal }))[0];
    if (!model) throw new Error(`no image model was found; list a provider and its pattern in ${configFile()}`);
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
      const model = await imageModel(ctx, signal);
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
    description: "Pick the image model generate_image uses",
    handler: async (_args, ctx) => {
      await scanned;
      const models = await ctx.modelRegistry.getAvailableOfType("image");
      if (!models.length) { ctx.ui.notify(`No image model was found; list a provider and its pattern in ${configFile()}`, "warning"); return; }
      const names = models.map((model) => `${model.provider}/${model.id}`);
      const picked = await ctx.ui.select(`Image model (now ${config.model ?? "unset"})`, names);
      if (!picked) return;
      writeModel(configFile(), picked);
      config = { ...config, model: picked };
      ctx.ui.notify(`generate_image now uses ${picked}`, "info");
    },
  });
}

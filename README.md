# pi-image

Scans OpenAI-compatible providers for image models, saves selected models to `<agentDir>/pi-image.json` under a virtual `pi-image` provider, and registers a `generate_image` tool for generating or editing images.

## Install

```sh
pi install ~/Work/pi-extension/pi-image
```

## Use

- `/image-model`: scans authenticated OpenAI-style chat providers (`openai-completions`, `openai-responses`) that do not already declare native image models, and opens a selector where each model can be set to `off`, `on` (registered under provider `pi-image`), or `default` (used by `generate_image`; otherwise the first `on` model). Picks are written atomically to `<agentDir>/pi-image.json` (mode `0600`). `/image-model` rereads the file each time it runs and on each pick, and refuses to overwrite a file that does not load (the list then shows the saved choices again).
- `generate_image`: generates images or edits/combines up to 16 input images (`png`, `jpg`/`jpeg`, `webp`, `gif`, max 20 MiB each). Models with `gemini` in their id use `/chat/completions` with `modalities: ["image", "text"]`; other saved models use `/images/generations` or `/images/edits`. Generated images are saved with mode `0600` inside a private `pi-image-*` temp directory under `os.tmpdir()` and returned to the model.

## Safety

- Input images are opened via file descriptor (`O_RDONLY | O_NONBLOCK`), verified with `fstat` to be regular files within 20 MiB, and magic-byte sniffed against their extension before base64 encoding.
- Provider credentials and base URLs are resolved from each model's source provider at request time; HTTP responses are bounded to 50 MiB.
- Generating images best-effort prunes `pi-image-*` temp directories older than 7 days that contain only regular generated image files (never following symlinks).

Run checks with `npm run typecheck && npm test`.

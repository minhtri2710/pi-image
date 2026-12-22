# pi-image reference

## Which providers are scanned

`/image-model` asks a provider for its model list when all of these hold:

- Pi has working credentials for it.
- It has a chat model that uses OpenAI's Chat Completions or Responses API (`openai-completions` or `openai-responses` in Pi).
- Pi does not already list image models for it.

To add your own compatible service, see Pi's [guide to compatible endpoints](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md#configure-a-compatible-endpoint).

A model is offered when its name contains `image`, `imagen`, `dall-e` or `flux`. Saved models stay in the list even if the provider no longer offers them, so you can turn them off.

A provider that fails, or does not answer within 10 seconds, is named at the top of the screen. `/image-model` works only in Pi's interactive screen.

## Settings file

Your choices are kept in `pi-image.json` in Pi's agent folder (normally `~/.pi/agent`):

```json
{
  "model": "openai/gpt-image-1",
  "models": { "openai/gpt-image-1": "images" }
}
```

`models` maps `provider/model` to how the model is called: `images` for OpenAI's image endpoints, `chat` for chat completions. The screen picks `chat` for names containing `gemini`. `model` is the default and must be one of `models`.

If the file cannot be read, pi-image says so and does not overwrite it. Fix or delete it, then run `/image-model` again.

## Using saved models from code

Saved models are listed in Pi under the provider `pi-image`, with names such as `pi-image/openai/gpt-image-1`. Scripts in Pi's code mode can call them with `models.generateImages`. The keys and address still come from the original provider, read at the time of each call.

## The generate_image tool

| Input | Meaning |
| --- | --- |
| `prompt` | What to make, or how to change the pictures |
| `images` | Up to 16 input files |
| `aspectRatio` | For example `16:9` |
| `size` | `1K`, `2K`, `4K` or a width and height such as `1536x1024` |

### Sizes

What a model accepts depends on the model and the provider.

- `chat` models get the aspect ratio, and a size such as `2K`.
- `images` models get a width and height. An exact size such as `1536x1024` is sent as written. Otherwise the aspect ratio picks square, wide or tall. `dall-e-2` always gets a square.

### Input files

Paths are found the way Pi's own `read` tool finds them. A leading `@` is part of the name. Each file must be an ordinary file of at most 20 MiB whose contents match its extension (`.png`, `.jpg`, `.jpeg`, `.webp` or `.gif`). Animated PNG is refused.

### Results

Each call saves its pictures, readable only by you, in a new `pi-image-*` folder in the system's temporary folder. They are also returned to the model.

After a successful generation, once per session, pi-image deletes such folders older than seven days. It leaves alone any folder that holds other files.

## Limits and errors

- For `images` models, input pictures are sent to `/images/edits` inside the JSON request. A service that accepts only file uploads there will refuse them.
- A provider that answers with a link to the picture instead of the picture itself causes an error. pi-image does not follow the link.
- Replies larger than 50 MiB are refused.

## Development

```sh
npm run typecheck && npm test
```

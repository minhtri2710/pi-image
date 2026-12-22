# pi-image

pi-image lets Pi make and edit pictures, using an image model from a service you already pay for.

![The Image models screen: a list of image models from two services, one set to default, one to on and three to off](docs/images/image-model.png)

## What you can do with it

- **Ask for a picture.** An icon, an illustration, a mockup: describe it and Pi writes the prompt and makes it.
- **Change a picture you have.** Point Pi at a file and say what to change.
- **Combine pictures.** Give up to 16, for example one for the layout and one for the colors.
- **Choose the model.** One screen lists the image models your services offer. You decide which ones Pi may use.

## Install

You need Pi 1.11 or newer and Node 22.18 or newer.

You also need a *provider* (a service that runs AI models) that Pi is set up to use, that speaks the OpenAI style of API and that offers image models. OpenAI with an API key is one. So is a compatible service you [added to Pi yourself](docs/reference.md#which-providers-are-scanned).

```sh
pi install https://github.com/minhtri2710/pi-image
```

Restart Pi.

## Your first picture

Open Pi and type:

```text
/image-model
```

pi-image asks your providers which models they have and shows the ones that make images, as in the picture above. Move to a model and press `enter` until it says `default`. Press `escape` to close.

Then ask in your own words:

```text
Draw a flat icon of a paper plane, blue on white, and save it as icon.png here.
```

Pi uses its new `generate_image` tool. The picture is saved in a temporary folder, and Pi can copy it where you want it.

## The model screen

| Setting | Meaning |
| --- | --- |
| `off` | Not used |
| `on` | Saved and available in Pi |
| `default` | The one `generate_image` uses |

With no default, the first saved model is used. Type to search the list.

## Good to know

- **Pictures cost money.** Your provider charges each one to your account. Pi's cost total does not include it.
- **Keep what you like.** Pictures sit in your system's temporary folder. pi-image deletes its own folders there when they are over seven days old, the next time you make a picture. Your system may clear them sooner.
- **Your files are sent out.** A picture you ask Pi to change goes to the provider of the model.
- **Some providers are left out.** If Pi already lists image models for a provider, as it does for OpenRouter, `/image-model` does not scan it.
- **Input files** must be PNG, JPEG, WebP or GIF, up to 20 MiB each.

Sizes, file paths, settings and error cases are in the [reference](docs/reference.md).

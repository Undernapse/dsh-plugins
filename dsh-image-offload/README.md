# Image offload

Keeps every model request within the image limit its route accepts. When a
conversation has accumulated more images than the route allows, the oldest
images are durably replaced by a bookmark — the attachment name, its id, and
its read-only local path — instead of being sent again. The model can re-open
that path with `read_image` when it still needs the picture, so nothing is
lost; the bytes simply stop occupying the request.

Without it, an over-limit request can fail the whole turn:

```
400: {"message":"At most 25 image(s) may be provided in one prompt. (parameter=image)","type":"BadRequestError","param":"image","code":400}
```

That error comes from an OpenAI-compatible gateway in front of the model. DSH's
own adapters never send it: they state the same overflow as
`IMAGE_OFFLOAD_REQUIRED`, which the shipped
`@deepseek-ai/dsh-compaction-image-offload` plugin already repairs. A gateway
error is an ordinary `INVALID_REQUEST`, so that plugin cannot see it and the
turn dies. This plugin covers both, and also trims *before* a request is sent,
so a gateway limit is usually never reached again.

## Where the limit comes from

The provider is the source of truth. For one route the plugin uses the
**smallest known** limit:

1. `providerLimits[<route>]` — an explicit override in this plugin's config.
2. The adapter's own configuration: `providers.<route>.maxRequestImages` on
   `@deepseek-ai/dsh-llm-pi-ai`, or `maxImagesPerRequest` on
   `@deepseek-ai/dsh-llm-deepseek`.
3. A limit the route stated in an earlier rejection (`At most 25 image(s)`),
   remembered for the rest of the process.
4. `maxImages` — an optional fallback, used only when the route never states a
   limit. It is unset by default.

Every known limit is a real refusal point, so the smallest wins; the
`maxImages` fallback applies only when nothing is known, so a guess never
overrules a fact.

Declare the real limit on the provider row and the plugin follows it:

```yaml
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      my-route:
        maxRequestImages: 25
```

## What it does

- **Proactive trim.** Before every request (`agent/pre-step`), it counts the
  retained images on the model-visible surface plus the images the new step is
  about to append. Beyond the resolved limit it appends one durable
  `image/offload` event selecting the oldest occurrences that no longer fit,
  keeping `reserve` images of headroom so one new picture still fits.
- **Gateway recovery.** When a route rejects a request and names an image
  limit, it records the same decision, remembers the limit, and retries instead
  of failing the turn.
- **Adapter recovery.** When DSH's own adapter raises `IMAGE_OFFLOAD_REQUIRED`
  with `offloadImages`, that exact count is honored, and the implied limit is
  learned so later requests are trimmed proactively.
- **Bounded.** One turn may spend `maxRecoveries` retries; after that the real
  failure is reported rather than retried forever.
- **Replay safe.** The decision is an ordinary session event projected by
  `image/offload`, so fork, resume, and replay derive the same request. The
  shipped projection is reused when mounted, and an equivalent fallback is
  registered only when the profile has none.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `providerLimits` | `{}` | Per-route image limits, for routes whose configuration states none. |
| `maxImages` | unset | Last-resort cap for routes that never state a limit. |
| `reserve` | `2` | Images kept below a known limit so a new picture still fits. |
| `proactive` | `true` | Trim before each request. |
| `recover` | `true` | Offload and retry when a route rejects a request for its images. |
| `maxRecoveries` | `3` | Retries one turn may spend before its failure is reported. |

## Install

From the package directory:

```sh
dsh plugin --profile <profile> add file:/absolute/path/to/dsh-image-offload
```

or install the directory as a bundle through the plugin manager
(`install_bundle` with the absolute package directory). The bundle patch
inserts one row, `image-offload`.

## Test

```sh
node --test test/
```

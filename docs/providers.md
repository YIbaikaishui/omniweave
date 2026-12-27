# Providers

omniweave ships six adapters built on the shared `BaseProvider` and `HttpClient`. All of them:

- resolve credentials per request through your `CredentialProvider`;
- send `Authorization: Bearer <apiKey>`;
- retry only transient failures and never retry malformed 2xx bodies;
- return English, typed errors with `code` and `recoverability`;
- accept `signal?: AbortSignal` through `process(task, { signal })`.

## Capability matrix

| Provider | Registry name | Image | Video | Speech | Async polling | Cancel | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Ark | `ark` | Sync generate/edit (`/images/generations`) | Async text/image/video-to-video (`/contents/generations/tasks`) | — | Yes | Yes (`DELETE`) | Parses `content` as object or array and `output.video_url` |
| Wanx (DashScope) | `wanx` | Sync Qwen/Z-Image, async images, Qwen edit/outpaint | Async text/image/reference-to-video and video edit | — | Yes | Yes (`POST /tasks/{id}/cancel`) | Route-specific endpoints; video edit duration uses task input |
| LLMS.BEST | `llms-best` | Sync (`gpt-image-*`) | Async Seedance (multipart + Ark-compatible keyframe), Veo, FaceTalk | — | Yes | Not implemented | Third-party aggregator/relay, community/experimental |
| Agnes | `agnes` | Sync (`/images/generations`) | Async (`/video/tasks`) | — | Yes | Yes (`DELETE`) | `queryStatus` propagates errors; it never fakes `RUNNING` |
| SenseNova | `sensenova` | Sync (`/images/generations`) | — | — | No | No | `queryStatus` throws `UNSUPPORTED_OPERATION`; `cancel` returns `false` |
| MiniMax TTS | `minimax` | — | — | Sync T2A (`/v1/t2a`) | No | No | Implements `AIProvider` for `TEXT_TO_SPEECH`; also exposes `textToSpeech()` |

Use `ProviderRegistry.withBuiltins(options)` to register all six, or pass a subset such as `builtins: ['ark', 'minimax']` to `createClient()`.

## Common task fields

```ts
const task = {
  id: 'task-1',
  type: 'VIDEO_GENERATION', // see ProviderTaskType
  model: 'my-logical-model', // or a concrete model in direct mode
  input: {
    prompt: '...',
    negativePrompt: '...',
    imageUrl: 'https://...',       // primary / first frame / reference
    imageUrls: ['https://...'],    // extra reference images
    lastFrameUrl: 'https://...',   // first/last-frame mode (needs imageUrl)
    videoUrl: 'https://...',       // reference video
    sourceVideoUrl: 'https://...', // source for video editing
    audioUrl: 'https://...',       // driving audio / reference audio
    duration: 5,
    resolution: '720p',
    size: '1280*720',
    aspectRatio: '16:9',
    n: 1,
    watermark: true,
    generateAudio: true,
    providerOptions: { /* provider-specific namespaces */ },
  },
  meta: { tenantId: 'tenant-1' }, // copied onto usage events
};
```

`ProviderTaskType` values: `IMAGE_GENERATION`, `IMAGE_TO_IMAGE`, `VIDEO_GENERATION`, `IMAGE_TO_VIDEO`, `VIDEO_TO_VIDEO`, `TEXT_TO_SPEECH`, `COMPOSE_VIDEO`.

Unified output shape (`ProviderTaskOutput`): `{ images?: { url, size? }[]; video?: { url, duration, size, providerName?, providerTaskId? }; audio?: { url, duration, format } }`.

## Ark (`ark`)

Source: `src/providers/ark.ts`.

- **Env:** `ARK_API_KEY`, optional `ARK_BASE_URL`.
- **Images:** `POST /images/generations` with `model`, `prompt`, `response_format: "url"`, `size` (default `1024x1024`), `watermark` (default `true`), and `image_urls` when `imageUrl`/`imageUrls` are present.
- **Video creation:** `POST /contents/generations/tasks`. Content parts are built with `buildMultimodalContent()` in order `text → reference_image* → reference_video → reference_audio`, or `text → first_frame → last_frame` when `lastFrameUrl` is set. The text prompt gets `--dur`, `--ratio` and `--watermark` flags when not already present. Top-level `ratio`, `duration`, `watermark` and `generate_audio` are included when available.
- **Status:** `GET /contents/generations/tasks/{id}`. Handles `content.video_url` as an object, `content[].video_url.url`, and `output.video_url`. A `succeeded` task without a video URL throws `PROVIDER_INVALID_OUTPUT`.
- **Cancel:** `DELETE /contents/generations/tasks/{id}` returns `true` on a 2xx JSON response, `false` otherwise.
- **Options:** `ArkProviderOptions` adds `requestTimeoutMs` for video creation (default 120 s).

## Wanx / DashScope (`wanx`)

Source: `src/providers/wanx.ts`.

- **Env:** `BAILIAN_API_KEY` / `BAILIAN_BASE_URL`; optional model overrides `WANX_IMAGE_MODEL`, `WANX_VIDEO_MODEL`, `WANX_I2V_MODEL`, or constructor options `defaultImageModel`, `defaultVideoModel`, `defaultImageToVideoModel`, `requestTimeoutMs`.
- **Sync images** (`z-image-turbo`, `qwen-image*`): `POST /services/aigc/multimodal-generation/generation`.
- **Qwen editing** (`IMAGE_TO_IMAGE` with `qwen-image*`): sends `imageUrl`, `imageUrls`, optional mask, then prompt text. Enable outpainting with `providerOptions.wanx.expandDirection` (plus optional `expandRatio`, `canvasSize`); it requires `imageUrl`.
- **Async images** (other models): `POST /services/aigc/image-generation/generation` with `X-DashScope-Async: enable`. Kling models map size/aspect ratio and `resolution`.
- **Text-to-video:** `wan2.7-*` and `happyhorse-1.0-*` use `/services/aigc/video-generation/video-synthesis`; other models use `/services/aigc/video-generation/generation`.
- **Image-to-video:** `wan2.7-r2v` and `happyhorse-1.0-r2v` build reference media; other models send `first_frame`, optional `last_frame`, and optional `driving_audio`. HappyHorse reference mode accepts images only (no reference video/audio, max 5).
- **Video edit:** `wan2.7-videoedit` (max 4 reference images) and `happyhorse-1.0-video-edit` (max 5). Requires `sourceVideoUrl`.
- **Prompt references:** `@图片N` is left untouched by default. Opt in with `providerOptions.wanx.promptRefStyle: 'image'` to translate `@图片N` to `图N` for video prompts.
- **Status:** `GET /tasks/{id}`. `usage.duration` is the output duration, except for `VIDEO_TO_VIDEO` where the task input duration wins when it is a positive number (billing duration can include both source and output). `PENDING`/`RUNNING`/`SUCCEEDED`/`FAILED`/`CANCELED` are recognized case-insensitively.
- **Cancel:** `POST /tasks/{id}/cancel`; returns `false` when the JSON body contains a `code`.
- **Error bodies:** a 200 JSON body with a non-empty `code` is treated as an upstream error and classified by its message.

## LLMS.BEST (`llms-best`) — third-party aggregator, community/experimental

Source: `src/providers/llms-best.ts`.

> **Disclaimer:** LLMS.BEST is an independent third-party aggregation/relay gateway, not an official vendor adapter. Its endpoints and model inventory can change without notice. The adapter is bundled for convenience and marked community/experimental; review its terms before relying on it in production. omniweave is not affiliated with LLMS.BEST or any model vendor.

- **Env:** `LLMS_BEST_API_KEY`, optional `LLMS_BEST_BASE_URL` (default `https://api.llms.best/v1`).
- **Model families:**
  - `seedance`: configured by `models.seedance` (defaults cover the base Seedance model, the cheap variant, and concrete resolution variants). The base model `seedance-2` resolves to a concrete provider model via the catalog's `resolution_options`, clamping unsupported tiers to the nearest configured tier; without a catalog it appends the requested tier (default `720p`).
  - `veo`: model ids starting with `veo3.1` (override with `models.veoPrefixes`).
  - `facetalk`: `facetalk` (override with `models.facetalk`).
  - `image`: `gpt-image-2`, `gpt-image-2.5-flare`, `gpt-image-2.6` (override with `models.image`).
- **Images:** `POST /images/generations` with `{ model, prompt, size, image_urls? }`.
- **Seedance:** multipart `POST /video/generations` with `model`, `prompt`, `duration` clamped to 4–15, `ratio` (`adaptive` by default, `16:9` for the cheap model), and remote assets uploaded as `image_1..3`, `video`, `audio`. Up to 3 reference images. `negativePrompt` is ignored with a warning.
- **Seedance first/last frame:** `POST {origin}/api/v3/contents/generations/tasks` with `content` roles `first_frame` and `last_frame`; mutually exclusive with `imageUrls`, `videoUrl` and `audioUrl`. Polling uses the same URL with `/{id}`.
- **Veo:** multipart `POST /videos` with `model`, `prompt`, `size` (`16x9`/`9x16`), `enable_upsample`, and optional `input_reference` from `imageUrl`, `imageUrls[0]` or `videoUrl`.
- **FaceTalk:** JSON `POST /videos` with `avatar_url` and one of `audio_url`, `audio_id` (`providerOptions.llmsBest.audioId`), `use_voice` (`voiceEngineId` + prompt) or `create_voice` (prompt only). Language comes from `providerOptions.llmsBest.language`, otherwise inferred from Chinese characters in the prompt.
- **Status routing:** Seedance → `/video/generations/{id}`; keyframe Seedance → Ark-compatible URL; Veo/FaceTalk → `/videos/{id}`; unknown models try Seedance first, then Videos. Missing `status`/`task_status` throws `UPSTREAM_RESPONSE_INVALID`, never an endless `RUNNING`.
- **Channel unavailable:** HTTP 400 (or JSON error) containing `No available channel for model` is retried up to `maxRetries` and returned as `MODEL_CHANNEL_UNAVAILABLE` (`recoverable`) with a model-agnostic message. The provider never upgrades the cheap model to another model on its own.
- **Cancel:** not implemented. Calling `cancel()` on the provider is undefined; `ProviderChain.cancel()` returns `false`.
- **Remote assets:** only `http`/`https` URLs; loopback, private, link-local, CGNAT and IPv4-mapped IPv6 hosts (for example `::ffff:127.0.0.1`) are blocked unless `allowPrivateRemoteHosts: true`; redirects are followed manually (`redirect: 'manual'`) for at most 5 hops with protocol and host re-validated on every hop target; size is capped by `maxRemoteFileBytes` (default 50 MiB) via `content-length` and streaming checks; failures map to `REMOTE_FILE_ERROR`, timeouts to `TIMEOUT`, transport errors to `NETWORK_ERROR`.
- **Prompt references:** `providerOptions.llmsBest.promptRefStyle: 'image'` opts into `@图片N → 图N` translation for first/last-frame prompts.
- **Options:** `LlmsBestProviderOptions` adds `models`, `maxRemoteFileBytes`, `allowPrivateRemoteHosts`, `requestTimeoutMs` (default 120 s).

## Agnes (`agnes`)

Source: `src/providers/agnes.ts`.

- **Env:** `AGNES_API_KEY`, optional `AGNES_BASE_URL`; option `requestTimeoutMs` (default 120 s).
- **Images:** `POST /images/generations` with `{ model, prompt, n, size }` and `extra_body.image` from the first reference URL. Reads `data[].url` or `output.data[].url`.
- **Video:** `POST /video/tasks` with `{ model, prompt, image_url?, duration?, size? }`.
- **Status:** `GET /video/tasks/{id}`. Reads `status` / `task_status` from `data` or the top level and video URLs from `output_url`, `video_url`, `result_url` (nested under `output` as well). Missing status throws `UPSTREAM_RESPONSE_INVALID`; HTTP failures and malformed responses propagate as typed errors instead of being swallowed as `RUNNING`.
- **Cancel:** `DELETE /video/tasks/{id}`.

## SenseNova (`sensenova`)

Source: `src/providers/sensenova.ts`.

- **Env:** `SENSENOVA_API_KEY`, optional `SENSENOVA_BASE_URL`; option `requestTimeoutMs` (default 120 s).
- **Images only:** `POST /images/generations` with `{ model, prompt, n, size }` (default `2752x1536`). Reads `data[].url` (or `b64_json` that is already a URL) and optional `size`/`dimensions`; `data:image` entries are skipped. Missing URLs throw `UPSTREAM_RESPONSE_INVALID`.
- **Synchronous lifecycle:** results are returned directly from `process()`. `queryStatus()` throws `UNSUPPORTED_OPERATION` (`terminal`) instead of fabricating `SUCCEEDED`; `cancel()` returns `false`.

## MiniMax TTS (`minimax`)

Source: `src/providers/minimax-tts.ts`.

- **Env:** `MINIMAX_API_KEY`, optional `MINIMAX_BASE_URL`; defaults `defaultModel: 'speech-02-hd'`, `defaultVoice: 'female-tianmei'`.
- **Endpoint:** `POST {base}/v1/t2a`; a trailing `/v1` on the base URL is not duplicated.
- **Request:** `stream: false`, MP3 at 32 kHz / 128 kbps, `voice_setting` with defaults `speed: 1`, `pitch: 0`, `volume: 1`, `latency: 'normal'`.
- **As `AIProvider`:** supports `TEXT_TO_SPEECH`. The prompt is the text; `providerOptions.minimax` can set `model`, `voice`, `speed`, `pitch`, `volume`. Output is `{ audio: { url, duration, format: 'mp3' } }`. Model precedence: `process` `providerModel` option → `providerOptions.minimax.model` → `task.model` → default model.
- **Legacy helper:** `provider.textToSpeech({ text, model?, voice?, speed?, pitch?, volume? })` returns `{ audio_url, duration, format }` and throws on errors.
- **Response validation:** requires a numeric `code`; non-zero codes are mapped to typed errors (`sensitive` → `CONTENT_REJECTED`, otherwise `MINIMAX_ERROR`); missing `data.audio_url`/`audio_file` throws `LlmUpstreamResponseError` via `upstreamShapeError`.
- **Streaming:** not supported; responses are read as a single JSON object.

## Building a custom provider

```ts
import {
  ErrorCode,
  ProviderCredentialResolver,
  createClient,
  defineProvider,
  type AIProvider,
} from 'omniweave';

const provider: AIProvider = {
  async process(task) {
    if (task.type !== 'IMAGE_GENERATION') {
      return {
        error: {
          code: ErrorCode.UNSUPPORTED_TASK,
          message: 'my-provider only supports images',
          recoverability: 'terminal',
        },
      };
    }
    return { output: { images: [{ url: 'https://cdn.example/out.png' }] } };
  },
};

const client = createClient({
  builtins: false,
  defaultProvider: 'my-provider',
  credentials: new ProviderCredentialResolver({
    explicit: { 'my-provider': { apiKey: 'key' } },
  }),
  plugins: [defineProvider('my-provider', () => provider)],
});
```

To use the shared HTTP client, credentials and error helpers, extend `BaseProvider` (not exported as a package entry point) or call `HttpClient` directly. Run the shared ten-class error contract for every new adapter.

## Related

- [Errors and recoverability](errors.md)
- [Configuration](configuration.md)
- [README](../README.md)

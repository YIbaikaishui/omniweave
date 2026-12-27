import { ErrorCode, ProviderError } from '../core/errors';
import type { ProviderTaskInput } from '../core/types';

/**
 * Hard cap for video reference images (imageUrl + imageUrls combined).
 * Matches the multipart field budget (image_1 .. image_3) used by video adapters.
 */
export const MAX_VIDEO_REFERENCE_IMAGES = 3;

export type MultimodalPartRole =
  | 'text'
  | 'reference_image'
  | 'first_frame'
  | 'last_frame'
  | 'reference_video'
  | 'reference_audio';

export type MultimodalPart =
  | { type: 'text'; text: string; role: 'text' }
  | { type: 'image_url'; role: 'reference_image' | 'first_frame' | 'last_frame'; url: string }
  | { type: 'video_url'; role: 'reference_video'; url: string }
  | { type: 'audio_url'; role: 'reference_audio'; url: string };

export interface BuildMultimodalContentOptions {
  /** Reference image limit; defaults to {@link MAX_VIDEO_REFERENCE_IMAGES}. `<= 0` disables truncation. */
  imageLimit?: number;
  /** Include the text prompt (default true). */
  includePrompt?: boolean;
  /** Include the reference video (default true). */
  includeVideo?: boolean;
  /** Include the reference audio (default true). */
  includeAudio?: boolean;
}

/**
 * Normalizes flat {@link ProviderTaskInput} fields into role-tagged multimodal parts.
 *
 * Output order is fixed: text -> reference_image* -> reference_video -> reference_audio.
 * When `lastFrameUrl` is present, first/last-frame mode emits only
 * text -> first_frame -> last_frame (reference inputs are mutually exclusive).
 */
export function buildMultimodalContent(
  input: ProviderTaskInput,
  options: BuildMultimodalContentOptions = {},
): MultimodalPart[] {
  const parts: MultimodalPart[] = [];

  if (options.includePrompt !== false) {
    const text = input.prompt?.trim();
    if (text) {
      parts.push({ type: 'text', text, role: 'text' });
    }
  }

  const firstFrameUrl = input.imageUrl?.trim();
  const lastFrameUrl = input.lastFrameUrl?.trim();

  if (lastFrameUrl) {
    if (!firstFrameUrl) {
      throw new ProviderError(
        ErrorCode.INVALID_INPUT,
        'Last-frame mode requires the first-frame imageUrl',
        { recoverability: 'terminal' },
      );
    }
    parts.push({ type: 'image_url', role: 'first_frame', url: firstFrameUrl });
    parts.push({ type: 'image_url', role: 'last_frame', url: lastFrameUrl });
    return parts;
  }

  for (const url of collectReferenceImages(input, options.imageLimit)) {
    parts.push({ type: 'image_url', role: 'reference_image', url });
  }

  if (options.includeVideo !== false) {
    const videoUrl = input.sourceVideoUrl?.trim();
    if (videoUrl) {
      parts.push({ type: 'video_url', role: 'reference_video', url: videoUrl });
    }
  }

  if (options.includeAudio !== false) {
    const audioUrl = input.audioUrl?.trim();
    if (audioUrl) {
      parts.push({ type: 'audio_url', role: 'reference_audio', url: audioUrl });
    }
  }

  return parts;
}

/**
 * Merges `imageUrl` and `imageUrls` into an ordered, de-duplicated, non-empty list.
 * `imageUrl` (primary/first frame) comes first and counts toward the limit.
 */
export function collectReferenceImages(
  input: ProviderTaskInput,
  limit: number = MAX_VIDEO_REFERENCE_IMAGES,
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string | undefined): void => {
    const url = raw?.trim();
    if (!url || seen.has(url)) return;
    seen.add(url);
    urls.push(url);
  };

  push(input.imageUrl);
  for (const url of input.imageUrls ?? []) {
    push(url);
  }

  return limit > 0 ? urls.slice(0, limit) : urls;
}

import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  MAX_VIDEO_REFERENCE_IMAGES,
  ProviderError,
  buildMultimodalContent,
  buildProviderTaskId,
  collectReferenceImages,
  parseProviderTaskId,
} from '../src/index';

describe('buildMultimodalContent', () => {
  it('exposes the shared reference image limit', () => {
    expect(MAX_VIDEO_REFERENCE_IMAGES).toBe(3);
  });

  it('emits text, reference images, video and audio in a fixed order', () => {
    const parts = buildMultimodalContent({
      prompt: 'Close-up of a character at night',
      imageUrl: 'https://cdn/primary.png',
      imageUrls: ['https://cdn/a.png', 'https://cdn/b.png'],
      sourceVideoUrl: 'https://cdn/ref.mp4',
      audioUrl: 'https://cdn/ref.mp3',
    });
    expect(parts).toEqual([
      { type: 'text', role: 'text', text: 'Close-up of a character at night' },
      { type: 'image_url', role: 'reference_image', url: 'https://cdn/primary.png' },
      { type: 'image_url', role: 'reference_image', url: 'https://cdn/a.png' },
      { type: 'image_url', role: 'reference_image', url: 'https://cdn/b.png' },
      { type: 'video_url', role: 'reference_video', url: 'https://cdn/ref.mp4' },
      { type: 'audio_url', role: 'reference_audio', url: 'https://cdn/ref.mp3' },
    ]);
  });

  it('skips blank prompts and blank URLs', () => {
    expect(
      buildMultimodalContent({ prompt: '   ', imageUrls: ['  ', ''], sourceVideoUrl: ' ', audioUrl: '' }),
    ).toEqual([]);
  });

  it('truncates reference images to the limit with imageUrl taking the first slot', () => {
    const parts = buildMultimodalContent(
      {
        imageUrl: 'https://cdn/primary.png',
        imageUrls: ['https://cdn/a.png', 'https://cdn/b.png', 'https://cdn/c.png'],
      },
      { imageLimit: 2 },
    );
    expect(
      parts.filter((part) => part.type === 'image_url').map((part) => part.url),
    ).toEqual(['https://cdn/primary.png', 'https://cdn/a.png']);
  });

  it('can disable prompt, video and audio parts independently', () => {
    const parts = buildMultimodalContent(
      {
        prompt: 'ignored',
        imageUrl: 'https://cdn/primary.png',
        sourceVideoUrl: 'https://cdn/ref.mp4',
        audioUrl: 'https://cdn/ref.mp3',
      },
      { includePrompt: false, includeVideo: false, includeAudio: false },
    );
    expect(parts.map((part) => part.type)).toEqual(['image_url']);

    const noPrompt = buildMultimodalContent(
      { prompt: 'ignored', sourceVideoUrl: 'https://cdn/v.mp4', audioUrl: 'https://cdn/a.mp3' },
      { includePrompt: false },
    );
    expect(noPrompt.map((part) => part.role)).toEqual(['reference_video', 'reference_audio']);
  });

  it('emits only text, first_frame and last_frame in first/last-frame mode', () => {
    const parts = buildMultimodalContent({
      prompt: 'Morph red into blue',
      imageUrl: 'https://cdn/first.png',
      lastFrameUrl: 'https://cdn/last.png',
      imageUrls: ['https://cdn/a.png'],
      sourceVideoUrl: 'https://cdn/ref.mp4',
      audioUrl: 'https://cdn/ref.mp3',
    });
    expect(parts).toEqual([
      { type: 'text', role: 'text', text: 'Morph red into blue' },
      { type: 'image_url', role: 'first_frame', url: 'https://cdn/first.png' },
      { type: 'image_url', role: 'last_frame', url: 'https://cdn/last.png' },
    ]);
  });

  it('throws a typed INVALID_INPUT error when lastFrameUrl has no first frame', () => {
    let caught: unknown;
    try {
      buildMultimodalContent({ lastFrameUrl: 'https://cdn/last.png' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).toMatchObject({
      code: ErrorCode.INVALID_INPUT,
      recoverability: 'terminal',
      message: 'Last-frame mode requires the first-frame imageUrl',
    });
  });
});

describe('collectReferenceImages', () => {
  it('merges imageUrl and imageUrls, de-duplicates, trims and preserves order', () => {
    expect(
      collectReferenceImages({
        imageUrl: 'https://cdn/primary.png',
        imageUrls: ['https://cdn/primary.png', ' https://cdn/a.png ', ''],
      }),
    ).toEqual(['https://cdn/primary.png', 'https://cdn/a.png']);
  });

  it('truncates to the default limit and disables truncation for limit <= 0', () => {
    expect(
      collectReferenceImages({
        imageUrls: ['1', '2', '3', '4', '5'],
      }),
    ).toEqual(['1', '2', '3']);
    expect(collectReferenceImages({ imageUrls: ['1', '2', '3', '4'] }, 0)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
    expect(collectReferenceImages({ imageUrls: ['1', '2', '3', '4'] }, -1)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
    expect(collectReferenceImages({})).toEqual([]);
  });
});

describe('provider task ids', () => {
  it('builds and parses provider-prefixed ids including colons in the remote id', () => {
    expect(buildProviderTaskId('llms-best', 'remote-1')).toBe('llms-best:remote-1');
    expect(parseProviderTaskId('llms-best:remote-1')).toEqual({
      providerName: 'llms-best',
      taskId: 'remote-1',
    });
    expect(parseProviderTaskId('ark:ns:remote')).toEqual({ providerName: 'ark', taskId: 'ns:remote' });
  });

  it('returns null for missing or malformed ids', () => {
    expect(parseProviderTaskId(null)).toBeNull();
    expect(parseProviderTaskId(undefined)).toBeNull();
    expect(parseProviderTaskId('')).toBeNull();
    expect(parseProviderTaskId('no-separator')).toBeNull();
    expect(parseProviderTaskId(':missing-provider')).toBeNull();
    expect(parseProviderTaskId('missing-task:')).toBeNull();
  });
});

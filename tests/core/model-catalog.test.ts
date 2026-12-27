import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CATALOG_TIMEOUT_MS,
  ErrorCode,
  JsonModelCatalog,
  normalizeResolutionTier,
  resolveBindingRouteMode,
} from '../../src/index';
import { CATALOG_CONFIG, createTestCatalog } from '../helpers';

const fixturePath = join(process.cwd(), 'tests', 'fixtures', 'catalog.json');

describe('JsonModelCatalog: construction and lookups', () => {
  it('defaults timeout to 30 seconds and accepts config/options overrides', () => {
    expect(new JsonModelCatalog().getDefaultTimeout()).toBe(DEFAULT_CATALOG_TIMEOUT_MS);
    expect(new JsonModelCatalog().getDefaultTimeout()).toBe(30_000);
    expect(new JsonModelCatalog({ defaultTimeout: 1500 }).getDefaultTimeout()).toBe(1500);
    expect(new JsonModelCatalog({ defaultTimeoutMs: 2500 }).getDefaultTimeout()).toBe(2500);
    expect(
      new JsonModelCatalog({ defaultTimeoutMs: 2500 }, { defaultTimeoutMs: 4000 }).getDefaultTimeout(),
    ).toBe(4000);
    expect(new JsonModelCatalog({ defaultTimeoutMs: -1 }).getDefaultTimeout()).toBe(30_000);
  });

  it('accepts an array of models and returns resolution pricing', () => {
    const catalog = new JsonModelCatalog([
      {
        id: 'demo',
        cost: 9,
        resolution_options: [
          { value: '720P', label: '720P', cost: 9, provider_model: 'demo-720' },
          { value: '1080p', label: '1080P', cost: 14, provider_model: 'demo-1080' },
        ],
      },
    ]);
    expect(catalog.getModelCost('demo')).toBe(9);
    expect(catalog.getModelCost(' missing ')).toBeUndefined();
    expect(catalog.getVideoModelConfig(' demo ')?.id).toBe('demo');
    expect(catalog.getVideoResolutionOption('demo', '720p')?.cost).toBe(9);
    expect(catalog.getVideoResolutionOption('demo', ' 720P ')?.provider_model).toBe('demo-720');
    expect(catalog.getVideoResolutionOption('demo', undefined)).toBeUndefined();
    expect(catalog.getVideoResolutionOption('demo', '4k')).toBeUndefined();
    expect(catalog.getVideoResolutionOptions('demo')).toHaveLength(2);
    expect(catalog.getVideoResolutionOptions('nope')).toEqual([]);
    expect(catalog.getVideoProviderModelId('demo', '1080p')).toBe('demo-1080');
    expect(catalog.getVideoProviderModelId('demo', '4k')).toBe('demo');
    expect(catalog.getVideoProviderModelId('missing', '1080p')).toBeUndefined();
    expect(catalog.getModelCost('demo')).toBe(9);
  });

  it('loads from a JSON file and via fromFile', () => {
    const catalog = new JsonModelCatalog(fixturePath);
    expect(catalog.getDefaultTimeout()).toBe(12345);
    expect(catalog.getVideoProviderModelId('demo-video', '720p')).toBe('demo-video-hd');
    const viaFactory = JsonModelCatalog.fromFile(fixturePath);
    expect(viaFactory.getModelCost('demo-video')).toBe(7);
  });

  it('throws readable INVALID_INPUT errors for missing or malformed catalog files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omniweave-catalog-'));
    const invalid = join(dir, 'invalid.json');
    writeFileSync(invalid, '{ not valid json', 'utf8');
    const nonObject = join(dir, 'array.json');
    writeFileSync(nonObject, '[1,2,3]', 'utf8');

    expect(() => JsonModelCatalog.fromFile(join(dir, 'missing.json'))).toThrowError(
      /Unable to read model catalog file/,
    );
    try {
      JsonModelCatalog.fromFile(invalid);
    } catch (error) {
      expect(error).toMatchObject({ code: ErrorCode.INVALID_INPUT, recoverability: 'terminal' });
    }
    expect(() => JsonModelCatalog.fromFile(nonObject)).toThrowError(/Invalid model catalog JSON/);
  });
});

describe('JsonModelCatalog: bindings and routing', () => {
  it('filters by task type, enabled flag, resolution tier and sorts by priority', () => {
    const catalog = createTestCatalog();
    const bindings = catalog.getModelProviderBindings(
      'seedance-2',
      'VIDEO_GENERATION',
      '720P',
    );
    expect(bindings.map((binding) => binding.priority)).toEqual([1, 2, 3]);
    expect(catalog.getModelProviderBindings('seedance-2', 'VIDEO_GENERATION', '2k')).toHaveLength(1);
    expect(catalog.getModelProviderBindings('seedance-2', 'VIDEO_GENERATION', '2K')[0]?.priority).toBe(2);
    expect(
      catalog
        .getModelProviderBindings('seedance-2', 'VIDEO_GENERATION', '480p')
        .map((binding) => binding.priority),
    ).toEqual([2, 3]);
    expect(catalog.getModelProviderBindings('unknown-model', 'VIDEO_GENERATION', '720p')).toEqual([]);
    expect(catalog.getModelProviderBindings('seedance-2', 'IMAGE_TO_IMAGE', '720p')).toEqual([]);

    const withDisabled: JsonModelCatalog = new JsonModelCatalog({
      models: [
        {
          id: 'm',
          providerChain: [
            { providerName: 'b', providerModel: 'b', taskTypes: ['VIDEO_GENERATION'], priority: 2, enabled: true },
            { providerName: 'a', providerModel: 'a', taskTypes: ['VIDEO_GENERATION'], priority: 1, enabled: true },
            { providerName: 'off', providerModel: 'off', taskTypes: ['VIDEO_GENERATION'], priority: 0, enabled: false },
          ],
        },
      ],
    });
    expect(withDisabled.getModelProviderBindings('m', 'VIDEO_GENERATION').map((b) => b.providerName)).toEqual([
      'a',
      'b',
    ]);
  });

  it('resolves provider models from resolutionProviderModels with fallbacks', () => {
    const catalog = createTestCatalog();
    const binding = catalog
      .getModelProviderBindings('seedance-2', 'VIDEO_GENERATION', '720p')
      .find((item) => item.priority === 2);
    expect(binding).toBeDefined();
    if (!binding) return;
    expect(catalog.resolveProviderModelForBinding(binding, '480P')).toBe('seedance-2.5-480p');
    expect(catalog.resolveProviderModelForBinding(binding, '2k')).toBe('seedance-2-2k');
    expect(catalog.resolveProviderModelForBinding(binding, undefined)).toBe('seedance-2-720p');
    expect(catalog.resolveProviderModelForBinding({ ...binding, resolutionProviderModels: { '1080P': 'upper' } }, '1080p')).toBe('upper');
    expect(catalog.resolveProviderModelForBinding({ ...binding, resolutionProviderModels: undefined }, '1080p')).toBe(
      binding.providerModel,
    );
    expect(catalog.resolveProviderModelForBinding({ ...binding, resolutionProviderModels: { '360p': 'x' } }, '1080p')).toBe(
      binding.providerModel,
    );
  });

  it('matches first/last-frame, reference and first-frame routes in precedence order', () => {
    const catalog = createTestCatalog();
    const seedance = 'seedance-2';

    expect(resolveBindingRouteMode('VIDEO_GENERATION')).toBe('text-to-video');
    expect(resolveBindingRouteMode('VIDEO_TO_VIDEO', { hasSourceVideo: true })).toBe('video-edit');
    expect(resolveBindingRouteMode('VIDEO_TO_VIDEO', {})).toBeNull();
    expect(resolveBindingRouteMode('IMAGE_TO_VIDEO', { hasPrimaryImage: true })).toBe(
      'first-frame-image-to-video',
    );
    expect(
      resolveBindingRouteMode('IMAGE_TO_VIDEO', { hasPrimaryImage: true, hasLastFrameImage: true }),
    ).toBe('first-last-frame-image-to-video');
    expect(
      resolveBindingRouteMode('IMAGE_TO_VIDEO', { referenceImageCount: 1, hasPrimaryImage: true }),
    ).toBe('reference-to-video');
    expect(resolveBindingRouteMode('IMAGE_TO_VIDEO', { hasReferenceAudio: true })).toBe(
      'reference-to-video',
    );
    expect(resolveBindingRouteMode('IMAGE_TO_VIDEO', {})).toBeNull();
    expect(resolveBindingRouteMode('IMAGE_GENERATION')).toBeNull();
    expect(resolveBindingRouteMode()).toBeNull();

    // Last-frame bindings are only eligible for the first/last-frame route.
    const keyframe = catalog.getModelProviderBindings(seedance, 'IMAGE_TO_VIDEO', '720p', {
      hasPrimaryImage: true,
      hasLastFrameImage: true,
    });
    expect(keyframe[0]).toMatchObject({
      routeMode: 'first-last-frame-image-to-video',
      priority: 0,
    });
    expect(
      catalog.getModelProviderBindings(seedance, 'IMAGE_TO_VIDEO', '2k', {
        hasPrimaryImage: true,
        hasLastFrameImage: true,
      })[0]?.priority,
    ).toBe(2);
  });

  it('filters by reference video/audio support flags', () => {
    const catalog = createTestCatalog();
    const happy = catalog.getModelProviderBindings(
      'happyhorse-1.0',
      'IMAGE_TO_VIDEO',
      '720p',
      { referenceImageCount: 1, hasReferenceVideo: true },
    );
    expect(happy).toEqual([]);
    const happyAudio = catalog.getModelProviderBindings(
      'happyhorse-1.0',
      'IMAGE_TO_VIDEO',
      '720p',
      { referenceImageCount: 1, hasReferenceAudio: true },
    );
    expect(happyAudio).toEqual([]);
    const happyRefs = catalog.getModelProviderBindings(
      'happyhorse-1.0',
      'IMAGE_TO_VIDEO',
      '720p',
      { referenceImageCount: 2 },
    );
    expect(happyRefs.map((binding) => binding.providerModel)).toEqual(['happyhorse-1.0-r2v']);
  });

  it('expands variants into parent bindings and individually addressable models', () => {
    const catalog = createTestCatalog();
    const wan = catalog.getVideoModelConfig('wan2.7');
    expect(wan?.variants).toHaveLength(4);
    expect(wan?.providerChain).toHaveLength(4);
    expect(catalog.getVideoModelConfig('wan2.7-t2v')?.providerChain?.[0]).toMatchObject({
      providerName: 'wanx',
      providerModel: 'wan2.7-t2v',
      routeMode: 'text-to-video',
      taskTypes: ['VIDEO_GENERATION'],
    });
    expect(catalog.getVideoModelConfig('wan2.7-t2v')?.cost).toBe(10);
    expect(catalog.getVideoResolutionOption('wan2.7', '1080p')?.cost).toBe(10);
    expect(catalog.getVideoProviderModelId('wan2.7', '1080p')).toBe('wan2.7');
  });

  it('normalizes resolution tiers', () => {
    expect(normalizeResolutionTier(' 720P ')).toBe('720p');
    expect(normalizeResolutionTier('2K')).toBe('2k');
    expect(normalizeResolutionTier('   ')).toBeUndefined();
    expect(normalizeResolutionTier()).toBeUndefined();
  });

  it('retains aliases and handles duplicate models deterministically', () => {
    const catalog = new JsonModelCatalog(CATALOG_CONFIG);
    expect(catalog.getVideoModelConfig('happyhorse-1.0-video-edit')?.providerChain?.[0]?.providerModel).toBe(
      'happyhorse-1.0-video-edit',
    );
    expect(catalog.getModelProviderBindings('happyhorse-1.0', 'VIDEO_TO_VIDEO', '720p', { hasSourceVideo: true })[0]?.providerModel).toBe(
      'happyhorse-1.0-video-edit',
    );
  });
});

/**
 * Real asynchronous video generation with a two-tier fallback chain:
 * LLMS.BEST (primary) -> Ark (backup), polled with exponential backoff.
 *
 * Required env: LLMS_BEST_API_KEY and ARK_API_KEY
 * Optional env: LLMS_BEST_BASE_URL, ARK_BASE_URL
 *
 * Run with: npx tsx examples/quickstart-video-chain.ts
 */
import {
  ProviderTaskType,
  createClient,
  type ModelCatalogConfig,
  type ProviderTask,
} from 'omniweave';

const LOGICAL_MODEL = 'seedance-2';

async function main(): Promise<void> {
  if (!process.env.LLMS_BEST_API_KEY || !process.env.ARK_API_KEY) {
    console.error('Both LLMS_BEST_API_KEY and ARK_API_KEY are required for the fallback quickstart.');
    process.exitCode = 1;
    return;
  }

  // The LLMS.BEST adapter is a third-party aggregator (community/experimental).
  // Both adapters are optional at runtime; remove either binding if you only have one key.
  const catalog: ModelCatalogConfig = {
    defaultTimeoutMs: 30_000,
    models: [
      {
        id: LOGICAL_MODEL,
        cost: 12,
        resolution_options: [
          { value: '720p', label: '720P', cost: 12, provider_model: `${LOGICAL_MODEL}-pro-720p` },
        ],
        providerChain: [
          {
            providerName: 'llms-best',
            providerModel: `${LOGICAL_MODEL}-pro-720p`,
            taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
            priority: 1,
            enabled: true,
            supportedResolutions: ['720p'],
          },
          {
            providerName: 'ark',
            providerModel: `doubao-${LOGICAL_MODEL}-0-260128`,
            taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
            priority: 2,
            enabled: true,
            supportedResolutions: ['720p'],
          },
        ],
      },
    ],
  };

  const client = createClient({
    builtins: ['llms-best', 'ark'],
    catalog,
    usageRecorder: {
      record: (event) => {
        console.log(
          `usage.status=${event.status} provider=${event.provider} model=${event.providerModel} estimatedCost=${event.estimatedCost}`,
        );
      },
    },
  });

  const task: ProviderTask = {
    id: `quickstart-video-${Date.now()}`,
    type: ProviderTaskType.VIDEO_GENERATION,
    model: LOGICAL_MODEL,
    input: {
      prompt: 'A paper boat drifting through a neon-lit canal, cinematic slow motion',
      duration: 5,
      resolution: '720p',
      aspectRatio: '16:9',
    },
  };

  const result = await client.run(task, {
    pollIntervalMs: 3_000,
    maxPollIntervalMs: 15_000,
    timeoutMs: 10 * 60_000,
  });

  if (result.status !== 'SUCCEEDED') {
    console.error(`Video generation failed: ${result.error?.code} ${result.error?.message}`);
    process.exitCode = 1;
    return;
  }

  const accepted = result.attempts?.find((attempt) => attempt.status === 'accepted');
  if (accepted?.fallbackFrom) {
    console.log(
      `fallbackFrom=${accepted.fallbackFrom.providerName}:${accepted.fallbackFrom.code} -> ${accepted.providerName}`,
    );
  }
  console.log(`providerTaskId=${result.providerTaskId ?? 'none'}`);
  console.log(`video.url=${result.output?.video?.url ?? 'none'}`);
  console.log(`video.duration=${result.output?.video?.duration ?? 'unknown'}`);
  console.log('done: video generated');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

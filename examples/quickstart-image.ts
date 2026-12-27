/**
 * Real synchronous image generation with the bundled Ark provider.
 *
 * Required env: ARK_API_KEY
 * Optional env: ARK_BASE_URL, OMNIWEAVE_IMAGE_MODEL
 *
 * Run with: npx tsx examples/quickstart-image.ts
 */
import { ProviderTaskType, createClient, type ProviderTask } from 'omniweave';

async function main(): Promise<void> {
  if (!process.env.ARK_API_KEY) {
    console.error('ARK_API_KEY is required for the real image quickstart.');
    process.exitCode = 1;
    return;
  }

  const client = createClient({
    builtins: ['ark'],
    defaultProvider: 'ark',
    usageRecorder: {
      record: (event) => {
        console.log(
          `usage.status=${event.status} provider=${event.provider} model=${event.providerModel} estimatedCost=${event.estimatedCost}`,
        );
      },
    },
  });

  const task: ProviderTask = {
    id: `quickstart-image-${Date.now()}`,
    type: ProviderTaskType.IMAGE_GENERATION,
    model: process.env.OMNIWEAVE_IMAGE_MODEL ?? 'doubao-seedream-3-0-t2i-250415',
    input: {
      prompt: 'A ceramic coffee cup on a sunlit windowsill, product photography',
      size: '1024x1024',
    },
  };

  const result = await client.run(task, { timeoutMs: 60_000 });
  if (result.status !== 'SUCCEEDED') {
    console.error(`Image generation failed: ${result.error?.code} ${result.error?.message}`);
    process.exitCode = 1;
    return;
  }

  for (const image of result.output?.images ?? []) {
    console.log(`image.url=${image.url}`);
  }
  console.log('done: image generated');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

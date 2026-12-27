/**
 * Offline, zero-key walkthrough:
 * primary channel 503 -> fallback -> accepted -> polling -> succeeded -> usage events.
 *
 * Run with: npm run example:mock
 */
import {
  ProviderCredentialResolver,
  ProviderTaskType,
  createClient,
  defineProvider,
  type ProviderTask,
  type UsageEvent,
} from 'omniweave';
import { createMockProvider } from 'omniweave/testing';

async function main(): Promise<void> {
  const primary = createMockProvider({
    name: 'primary',
    processResults: [
      {
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: 'primary returned HTTP 503',
          recoverability: 'recoverable',
          providerName: 'primary',
        },
      },
    ],
  });

  const backup = createMockProvider({
    name: 'backup',
    processResults: [{ providerTaskId: 'mock-job-42' }],
    statusSequence: [
      { status: 'PENDING' },
      { status: 'RUNNING' },
      {
        status: 'SUCCEEDED',
        output: {
          video: {
            url: 'https://mock.omniweave.dev/demo.mp4',
            duration: 5,
            size: '720p',
          },
        },
      },
    ],
  });

  const usageEvents: UsageEvent[] = [];
  const usageRecorder = { record: (event: UsageEvent) => usageEvents.push(event) };

  const client = createClient({
    builtins: false,
    // Mock providers still pass the chain's credential gate; any non-empty key works offline.
    credentials: new ProviderCredentialResolver({
      env: {},
      explicit: {
        primary: { apiKey: 'mock-primary-key' },
        backup: { apiKey: 'mock-backup-key' },
      },
    }),
    plugins: [
      defineProvider('primary', () => primary),
      defineProvider('backup', () => backup),
    ],
    catalog: {
      models: [
        {
          id: 'demo-video',
          cost: 10,
          resolution_options: [{ value: '720p', label: '720P', cost: 10 }],
          providerChain: [
            {
              providerName: 'primary',
              providerModel: 'primary-video',
              taskTypes: ['VIDEO_GENERATION'],
              priority: 1,
              enabled: true,
            },
            {
              providerName: 'backup',
              providerModel: 'backup-video',
              taskTypes: ['VIDEO_GENERATION'],
              priority: 2,
              enabled: true,
            },
          ],
        },
      ],
    },
    usageRecorder,
  });

  const task: ProviderTask = {
    id: 'demo-task-1',
    type: ProviderTaskType.VIDEO_GENERATION,
    model: 'demo-video',
    input: {
      prompt: 'A paper boat drifting through a neon-lit canal, cinematic slow motion',
      duration: 5,
      resolution: '720p',
    },
    meta: { tenantId: 'demo-tenant' },
  };

  const polledStatuses: string[] = [];
  const result = await client.run(task, {
    pollIntervalMs: 4,
    maxPollIntervalMs: 16,
    timeoutMs: 2_000,
    onUpdate: (update) => {
      if (update.phase === 'polling' && update.status) {
        polledStatuses.push(update.status);
      }
    },
  });

  if (result.status !== 'SUCCEEDED' || !result.output?.video) {
    throw new Error(`Expected SUCCEEDED video, got ${result.status}: ${result.error?.message ?? ''}`);
  }

  // The chain records usage at acceptance. Once the async task succeeds, a host
  // typically settles the same usage row; we mirror that here with a succeeded event.
  const accepted = usageEvents.find((event) => event.status === 'accepted');
  if (!accepted) throw new Error('Expected an accepted usage event');
  const settled: UsageEvent = { ...accepted, status: 'succeeded' };
  usageRecorder.record(settled);

  const attempts = result.attempts ?? [];
  const acceptedAttempt = attempts.find((attempt) => attempt.status === 'accepted');
  const fallback = acceptedAttempt?.fallbackFrom;

  console.log('omniweave mock quickstart (offline, no API keys)');
  console.log(`fallbackFrom=${fallback?.providerName ?? 'none'}:${fallback?.code ?? 'none'}`);
  console.log(`providerTaskId=${result.providerTaskId ?? 'none'}`);
  console.log(`poll.statuses=${polledStatuses.join(' -> ')}`);
  console.log(`video.url=${result.output.video.url}`);
  for (const event of usageEvents) {
    console.log(
      `usage.status=${event.status} provider=${event.provider} estimatedCost=${event.estimatedCost}`,
    );
  }

  const latestUsage = usageEvents.at(-1);
  if (
    !fallback ||
    !result.providerTaskId?.startsWith('backup:') ||
    latestUsage?.status !== 'succeeded'
  ) {
    throw new Error('Quickstart assertions failed');
  }
  console.log('done: primary 503 -> backup accepted -> polled -> succeeded');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

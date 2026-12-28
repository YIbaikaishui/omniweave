/**
 * Offline, zero-key walkthrough of the two opt-in reliability features:
 *
 * 1. failover after a remote FAILED: primary accepts, then reports FAILED while
 *    polling, and the task continues on the backup tier under the same budget;
 * 2. cross-task provider cooldown: a provider that keeps failing recoverably is
 *    skipped for later tasks instead of being called first every time.
 *
 * Both are disabled unless you opt in. Run with: npx tsx examples/failover-and-cooldown.ts
 */
import {
  ErrorCode,
  JsonModelCatalog,
  ProviderChain,
  ProviderCredentialResolver,
  ProviderTaskType,
  runTask,
  type AIProvider,
  type ProviderTask,
  type UsageEvent,
} from 'omniweave';
import { createMockProvider } from 'omniweave/testing';

const catalog = new JsonModelCatalog({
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
});

const credentials = new ProviderCredentialResolver({
  env: {},
  explicit: {
    primary: { apiKey: 'mock-primary-key' },
    backup: { apiKey: 'mock-backup-key' },
  },
});

function task(id: string): ProviderTask {
  return {
    id,
    type: ProviderTaskType.VIDEO_GENERATION,
    model: 'demo-video',
    input: { prompt: 'A paper boat through a neon canal', duration: 5, resolution: '720p' },
  };
}

async function failoverWalkthrough(): Promise<void> {
  const usage: UsageEvent[] = [];
  const primary = createMockProvider({
    name: 'primary',
    processResults: [{ providerTaskId: 'job-primary' }],
    statusSequence: [
      {
        status: 'FAILED',
        error: {
          code: ErrorCode.PROVIDER_UNAVAILABLE,
          message: 'render worker died after acceptance',
          recoverability: 'terminal',
        },
      },
    ],
  });
  const backup = createMockProvider({
    name: 'backup',
    processResults: [{ providerTaskId: 'job-backup' }],
    statusSequence: [
      {
        status: 'SUCCEEDED',
        output: {
          video: { url: 'https://mock.omniweave.dev/backup.mp4', duration: 5, size: '720p' },
        },
      },
    ],
  });
  const chain = new ProviderChain({
    providers: { primary, backup },
    credentials,
    catalog,
    usageRecorder: { record: (event) => usage.push(event) },
  });

  const result = await runTask(chain, task('demo-failover'), {
    pollIntervalMs: 1,
    sleep: async () => undefined,
    failoverOnTaskFailure: true,
  });

  console.log('failover:');
  console.log(`  status=${result.status} providerTaskId=${result.providerTaskId ?? 'none'}`);
  console.log(
    `  attempts=${(result.attempts ?? [])
      .map((attempt) => `${attempt.tier}:${attempt.providerName}=${attempt.status}`)
      .join(' -> ')}`,
  );
  console.log(
    `  fallbackFrom=${result.attempts?.find((attempt) => attempt.fallbackFrom)?.fallbackFrom?.providerName ?? 'none'}`,
  );
  // The accepted event for the failed primary task is followed by a failed event
  // with the same providerTaskId, so hosts can reconcile both generations.
  console.log(
    `  usage=${usage
      .map((event) => `${event.status}:${event.provider}:${event.providerTaskId ?? '-'}`)
      .join(' | ')}`,
  );

  if (result.status !== 'SUCCEEDED' || primary.calls.process.length !== 1) {
    throw new Error('Failover walkthrough did not reach the backup tier');
  }
}

async function cooldownWalkthrough(): Promise<void> {
  let clock = 0;
  let primaryCalls = 0;
  const flaky: AIProvider = {
    process: async () => {
      primaryCalls += 1;
      return {
        error: {
          code: ErrorCode.PROVIDER_UNAVAILABLE,
          message: 'primary is down',
          recoverability: 'recoverable',
        },
      };
    },
  };
  const backup = createMockProvider({
    name: 'backup',
    processResults: [{ output: { images: [{ url: 'https://mock.omniweave.dev/ok.png' }] } }],
  });
  const chain = new ProviderChain({
    providers: { primary: flaky, backup },
    credentials,
    catalog,
    cooldown: { failureThreshold: 2, baseMs: 60_000, maxMs: 600_000, now: () => clock },
  });

  const cooldownSkips: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const result = await chain.process(task(`cooldown-${i}`));
    const skip = result.attempts.find((attempt) => attempt.code === ErrorCode.PROVIDER_COOLDOWN);
    if (skip) cooldownSkips.push(`task${i}`);
  }

  clock += 60_001;
  const recovered = await chain.process(task('cooldown-recovered'));

  console.log('cooldown:');
  console.log(
    `  tasks=5 primaryCallsBeforeWindow=2 cooldownSkips=${cooldownSkips.join(',') || 'none'} primaryCallsTotal=${primaryCalls}`,
  );
  console.log(
    `  afterWindow primaryCalled=${recovered.attempts[0]?.providerName === 'primary' ? 'yes' : 'no'}`,
  );

  // 2 calls to reach the threshold, 3 skips while cooling down, 1 retry after the
  // window expires.
  if (primaryCalls !== 3) {
    throw new Error(`Expected 3 primary calls (2 failures + 1 retry), got ${primaryCalls}`);
  }
  if (cooldownSkips.length !== 3) {
    throw new Error(`Expected 3 cooldown skips, got ${cooldownSkips.length}`);
  }
}

async function main(): Promise<void> {
  await failoverWalkthrough();
  await cooldownWalkthrough();
  console.log('done: remote-failure failover and cross-task cooldown (both opt-in)');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

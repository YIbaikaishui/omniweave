/**
 * Offline walkthrough: a hand-written provider (no vendor SDK), a per-task
 * `budgetPoints` guardrail, and a `usageRecorder` ledger.
 *
 * Run with: npx tsx examples/custom-provider-budget-usage.ts
 */
import {
  JsonModelCatalog,
  ProviderChain,
  ProviderTaskType,
  type AIProvider,
  type ProviderTask,
  type UsageEvent,
} from 'omniweave';

// A provider is just an object with `process()` (plus optional queryStatus/cancel).
const thumbnailer: AIProvider = {
  async process(task: ProviderTask) {
    const prompt = typeof task.input.prompt === 'string' ? task.input.prompt : 'image';
    return {
      output: { images: [{ url: `https://cdn.example/${encodeURIComponent(prompt)}.png` }] },
    };
  },
};

const usage: UsageEvent[] = [];
const chain = new ProviderChain({
  providers: { thumbnailer }, // no API key needed: credentials are omitted
  catalog: new JsonModelCatalog({
    models: [
      {
        id: 'thumb',
        cost: 4,
        providerChain: [
          {
            providerName: 'thumbnailer',
            providerModel: 'thumb-v1',
            taskTypes: ['IMAGE_GENERATION'],
            priority: 1,
            enabled: true,
          },
        ],
      },
    ],
  }),
  usageRecorder: { record: (event) => usage.push(event) },
});

function task(id: string): ProviderTask {
  return {
    id,
    type: ProviderTaskType.IMAGE_GENERATION,
    model: 'thumb',
    input: { prompt: 'ceramic cup', n: 1 },
  };
}

// Budget 4 covers the 4-point attempt; budget 2 stops before calling the provider.
const ok = await chain.process(task('thumb-1'), { budgetPoints: 4 });
const overBudget = await chain.process(task('thumb-2'), { budgetPoints: 2 });

console.log(`ok.url=${ok.output?.images?.[0]?.url ?? 'none'}`);
console.log(`overBudget.code=${overBudget.error?.code ?? 'none'}`);
console.log(
  `usage=${usage.map((event) => `${event.status}:${event.provider}:${event.estimatedCost}`).join(', ')}`,
);

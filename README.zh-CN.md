# omniweave

**面向 TypeScript 的供应商无关媒体生成编排库。** 把图片、视频与语音供应商编织成一条可靠流水线：声明式降级链、异步任务轮询、预算护栏、用量归因，以及可读的上游响应诊断。

[![npm version](https://img.shields.io/npm/v/omniweave.svg)](https://www.npmjs.com/package/omniweave)
[![CI](https://github.com/YIbaikaishui/omniweave/actions/workflows/ci.yml/badge.svg)](https://github.com/YIbaikaishui/omniweave/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Types: TypeScript](https://img.shields.io/badge/types-TypeScript-3178c6.svg)](https://www.typescriptlang.org/)

[English](README.md) · 简体中文

---

## 为什么选择 omniweave？

媒体生成 API 不是聊天补全。它们慢、异步、按秒或按张计费，而且失败方式千差万别：一家网关返回 503，另一家以 HTTP 200 返回 HTML 落地页，或者把内容审核拒绝藏进 200 的 JSON 响应里。

omniweave 用一层轻量 TypeScript 代码统一处理这些问题：

- **媒体优先的任务模型** — 图片、视频（同步或异步）与语音共享同一套 `AIProvider` 契约：`process`、可选的 `queryStatus` 与 `cancel`。
- **声明式降级链** — 错误分为 `recoverable` / `terminal`；缺少密钥的通道自动跳过；`maxAttempts` 与 `budgetPoints` 双重护栏阻止失控重试；每次尝试都记录 `tier` 与 `fallbackFrom`。
- **异步生命周期执行器** — `runTask()` 封装「提交 → 指数退避轮询 → 终态」，支持 `AbortSignal` 取消、超时、远端取消与进度回调。
- **可读的上游诊断** — `readUpstreamJson` 把 HTML 200、空响应体、`null` 与 `{}` 变成带状态码、content-type、URL 和前 80 字节的错误，不再出现 `Cannot read properties of undefined`。
- **零运行时依赖** — 核心不绑定任何框架，只依赖 `fetch`、`FormData` 与 `AbortController`，无需 NestJS 或厂商 SDK。
- **可选的可靠性增强** — provider 受理后又失败的任务可继续走下一档（`failoverOnTaskFailure`）；持续失败的 provider 会跨任务短暂跳过（`cooldown`）。两者默认关闭，见[可靠性增强（默认关闭）](#可靠性增强默认关闭)。
- **开箱即用但全部可选** — 6 个内置适配器、环境变量凭据、JSON 模型目录、测试替身（`omniweave/testing`）与可选 NestJS 适配层（`omniweave/nest`）。

## 架构

```mermaid
flowchart TB
  App["你的应用"] --> Client["createClient() / runTask()"]
  Client --> Runner["runTask(): 提交、轮询、取消、超时"]
  Client --> Chain["ProviderChain: 降级 + 护栏"]
  Runner --> Chain
  Chain --> Catalog["ModelCatalog: 绑定、定价、路由"]
  Chain --> Creds["CredentialProvider: 显式 > 自定义 > 环境变量 > 默认表"]
  Chain --> Usage["UsageRecorder + CostCalculator"]
  Chain --> Registry["ProviderRegistry + defineProvider()"]
  Registry --> Ark["Ark"]
  Registry --> Wanx["Wanx / DashScope"]
  Registry --> LB["LLMS.BEST（社区）"]
  Registry --> Agnes["Agnes"]
  Registry --> SN["SenseNova"]
  Registry --> MM["MiniMax TTS"]
  Registry --> Custom["自定义 Provider 插件"]
  Ark --> HTTP["HttpClient: 超时、重试、Retry-After、抖动"]
  Wanx --> HTTP
  LB --> HTTP
  Agnes --> HTTP
  SN --> HTTP
  MM --> HTTP
  HTTP --> Upstream[("供应商 API")]
```

## 安装

```bash
npm install omniweave
```

要求 **Node.js 18.18 或更高版本**。核心包**零运行时依赖**；`@nestjs/common` 是可选 peer 依赖，仅在导入 `omniweave/nest` 时需要。

**仅支持 Node：** 根入口静态导入了 `node:fs`（`src/core/model-catalog.ts`）以读取目录 JSON 文件，因此 omniweave 面向 Node.js 服务端、worker 与 CLI，不适用于浏览器或 Edge 运行时打包；本项目不提供浏览器版本。

## 30 秒快速上手

### 1. 同步图片生成

设置 `ARK_API_KEY` 后：

```ts
import { ProviderTaskType, createClient } from 'omniweave';

const client = createClient({ builtins: ['ark'], defaultProvider: 'ark' });

const result = await client.process({
  id: 'image-1',
  type: ProviderTaskType.IMAGE_GENERATION,
  model: 'doubao-seedream-3-0-t2i-250415', // 替换为账号可用的 Ark 图片模型
  input: {
    prompt: '阳光窗台上的陶瓷咖啡杯，产品摄影',
    size: '1024x1024',
  },
});

if (result.error) throw new Error(`${result.error.code}: ${result.error.message}`);
console.log(result.output?.images);
```

完整可运行版本见 [examples/quickstart-image.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-image.ts)。

### 2. 异步视频：降级链 + 轮询

用模型目录描述逻辑模型、通道绑定与价格。设置 `LLMS_BEST_API_KEY` 与 `ARK_API_KEY` 后：

```ts
import { ProviderTaskType, createClient } from 'omniweave';

const client = createClient({
  builtins: ['llms-best', 'ark'],
  catalog: {
    models: [
      {
        id: 'seedance-2',
        cost: 12,
        resolution_options: [{ value: '720p', label: '720P', cost: 12 }],
        providerChain: [
          {
            providerName: 'llms-best',
            providerModel: 'seedance-2-pro-720p',
            taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
            priority: 1,
            enabled: true,
            supportedResolutions: ['720p'],
          },
          {
            providerName: 'ark',
            providerModel: 'doubao-seedance-2-0-260128',
            taskTypes: ['VIDEO_GENERATION', 'IMAGE_TO_VIDEO'],
            priority: 2,
            enabled: true,
            supportedResolutions: ['720p'],
          },
        ],
      },
    ],
  },
  usageRecorder: {
    record: (event) => console.log(event.status, event.provider, event.estimatedCost),
  },
});

const result = await client.run(
  {
    id: 'video-1',
    type: ProviderTaskType.VIDEO_GENERATION,
    model: 'seedance-2',
    input: { prompt: '纸船驶过霓虹灯下的运河，电影感慢镜头', duration: 5, resolution: '720p' },
  },
  { pollIntervalMs: 3000, maxPollIntervalMs: 15000, timeoutMs: 10 * 60_000 },
);

if (result.status === 'SUCCEEDED') {
  console.log(result.providerTaskId, result.output?.video?.url);
  console.log(result.attempts.find((a) => a.fallbackFrom)?.fallbackFrom);
} else {
  console.error(result.status, result.error);
}
```

主通道返回可恢复错误（例如 HTTP 503）时，链会自动切到 Ark，返回带前缀的 `providerTaskId`（`ark:...`），随后 `runTask()` 轮询直至完成。完整可运行版本见 [examples/quickstart-video-chain.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-video-chain.ts)。

更喜欢 JSON 文件？使用 `new JsonModelCatalog('./models.json')`，或直接给 `createClient()` 传 `catalog: './models.json'`。详见 [docs/configuration.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md)。

### 可靠性增强（默认关闭）

以下两项覆盖「链已经返回之后」才发生的失败，均只追加可选字段，`ProviderChain.process()` 签名不变。

**受理后远端失败的任务继续走下一档。** provider 可能先受理、几分钟后在轮询阶段才失败。打开 `failoverOnTaskFailure` 后，`runTask()` 会把明确的 `FAILED` 交给 `ProviderChain.failover()`，从下一档继续，沿用原任务 ID、预算与 `maxAttempts`，并把第二档追加到 attempts：

```ts
const result = await client.run(task, {
  pollIntervalMs: 3_000,
  failoverOnTaskFailure: true, // 默认 false
  maxTaskFailovers: 1, // 默认 1；总预算与提交共享
});
```

- 只有 `queryStatus()` 明确返回 `FAILED` 才触发。提交错误、取消、超时、状态不明都不触发——原任务可能仍在远端运行并计费。
- 转投提交期间取消或超时：`runTask()` 立即返回并取消旧任务 ID；备用任务若迟到返回 ID，会再被取消一次（尽力而为，永不返回 ID 的备用任务无法取消）。
- 失败档会补一条 `status: 'failed'` 的用量事件，携带同一个 `providerTaskId`，便于宿主对账而不是重复计费。
- **风险：** 若上游其实已排入该任务，转投会产生第二次生成费用。可靠性不如成本重要时保持关闭，并阅读[配置说明](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md#failover-after-a-remote-failed)。

**持续失败的 provider 冷却。** 给链配置 `cooldown`，反复可恢复失败的 provider 会在后续任务中被暂时跳过，而不是每次都先打它：

```ts
const chain = new ProviderChain({
  providers: registry,
  catalog,
  cooldown: { failureThreshold: 3, baseMs: 30_000, maxMs: 600_000 }, // 不传即关闭
});
```

冷却会记录一条 `PROVIDER_COOLDOWN` 失败档（可恢复，且不消耗 `maxAttempts`）后继续下一档。状态只存在 `ProviderChain` 实例内存中，不跨进程或主机共享。

### 3. 离线运行 Mock 示例（无需任何 Key）

```bash
npm run example:mock
```

`examples/mock-quickstart.ts` 离线跑通完整链路：主通道 503 → 切换备用 → 受理 → 轮询 → 成功 → 记录用量。它使用 `createMockProvider` 与 `defineProvider`，无需网络与凭据。预期输出包含：

```text
fallbackFrom=primary:PROVIDER_UNAVAILABLE
providerTaskId=backup:mock-job-42
usage.status=succeeded provider=backup estimatedCost=10
```

### 4. NestJS 适配

```ts
import { Module } from '@nestjs/common';
import { JsonModelCatalog, ProviderChain, ProviderRegistry } from 'omniweave';
import { OmniweaveModule } from 'omniweave/nest';

const catalog = new JsonModelCatalog('./models.json');
const registry = ProviderRegistry.withBuiltins({ catalog });
const chain = new ProviderChain({ providers: registry, catalog });

@Module({
  imports: [OmniweaveModule.forRoot({ registry, chain, isGlobal: true })],
})
export class AppModule {}
```

在需要处注入 `OMNIWEAVE_PROVIDER_CHAIN` 或 `OMNIWEAVE_PROVIDER_REGISTRY`。同时提供 `forRootAsync()`，并导出兼容旧命名的 token（`PROVIDER_CONFIG_PORT`、`PROVIDER_MODEL_CONFIG_PORT`、`LLM_PROVIDER_CONFIG_PORT`、`AUDIO_MODEL_CONFIG_PORT`、`GENERATION_USAGE_RECORDER_PORT`），便于平滑迁移。核心模块从不导入 `@nestjs/common`。

## Provider 能力矩阵

| Provider | 注册名 | 图片 | 视频 | 语音 | 同步 / 异步 | `queryStatus` | `cancel` | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Ark**（火山方舟） | `ark` | 生成 / 编辑 | 文生、首尾帧、参考生、视频编辑 | — | 图片同步，视频异步 | ✅ | ✅ | 兼容 content 对象/数组与 `output.video_url` |
| **Wanx**（百炼 DashScope） | `wanx` | Qwen/Z-Image 同步、异步文生图、Qwen 编辑与扩图 | 文生、图生、参考生、视频编辑 | — | 混合 | ✅ | ✅ | 按线路选择端点；视频编辑时长取任务入参 |
| **LLMS.BEST** | `llms-best` | `gpt-image-*` | Seedance、Veo、FaceTalk | — | 图片同步，视频异步 | ✅ | — | 第三方聚合中转；**社区/实验性** |
| **Agnes** | `agnes` | 同步 | 异步 | — | 混合 | ✅ | ✅ | 查询异常直接上抛，不再伪装 `RUNNING` |
| **SenseNova** | `sensenova` | 同步 | — | — | 仅同步 | 抛出 `UNSUPPORTED_OPERATION` | 返回 `false` | 同步图片供应商 |
| **MiniMax TTS** | `minimax` | — | — | T2A MP3 | 同步 | — | — | 为 `TEXT_TO_SPEECH` 实现 `AIProvider`；不支持流式 |

所有适配器共享同一套错误契约、重试策略与诊断层。各供应商的完整选项与注意事项见 [docs/providers.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/providers.md)。

## 配置速览

```ts
import {
  JsonModelCatalog,
  ProviderCredentialResolver,
  createClient,
} from 'omniweave';

const client = createClient({
  credentials: new ProviderCredentialResolver({
    explicit: { ark: { apiKey: process.env.MY_ARK_KEY } }, // 最高优先级
  }),
  catalog: new JsonModelCatalog('./models.json'),
  builtins: ['ark', 'wanx', 'llms-best', 'agnes', 'sensenova', 'minimax'], // 也可传 false 或子集
  defaultProvider: 'ark', // 仅在未传 catalog 的直连模式下生效
  retry: { maxRetries: 3, baseDelay: 1000, maxDelay: 10000, jitter: 0.2 },
  timeoutMs: 30_000,
  usageRecorder: { record: (event) => console.log(event) },
});
```

- **凭据优先级：** 显式传入 → 自定义 resolver → 环境变量 → 内置默认 baseUrl。默认环境变量：`ARK_*`、`BAILIAN_*`（Wanx）、`LLMS_BEST_*`、`AGNES_*`、`SENSENOVA_*`、`MINIMAX_*`。
- **直连模式：** 不传 `catalog`，设置 `defaultProvider`（或只注册一个 provider），直接用 `task.model` 调用。
- **目录模式：** 绑定按任务类型、启用状态、清晰度档位、路由模式（首尾帧 → 参考 → 首帧）与参考素材能力过滤，再按 `priority` 升序尝试。
- **任务执行器：** `runTask(source, task, { pollIntervalMs, maxPollIntervalMs, timeoutMs, signal, onUpdate })`。

完整 Schema、环境变量表与路由规则见 [docs/configuration.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md)。

## 错误与可恢复性

每个错误都有稳定的 `code`、英文 `message` 与 `recoverability`（`recoverable | terminal`）。

| 错误码 | 可恢复性 | 触发场景 |
| --- | --- | --- |
| `QUOTA_EXCEEDED` | recoverable | HTTP 429、限流、余额/额度不足 |
| `TIMEOUT` | recoverable | 请求或任务超时 |
| `MODEL_CHANNEL_UNAVAILABLE` | recoverable | 上游无可用模型通道 |
| `PROVIDER_UNAVAILABLE` | recoverable | 重试后仍返回 HTTP 5xx |
| `NETWORK_ERROR` | recoverable | 连接、DNS 或 fetch 失败 |
| `CONTENT_REJECTED` | terminal | 内容审核或安全拦截 |
| `AUTHENTICATION_FAILED` / `PERMISSION_DENIED` | terminal | HTTP 401 / 403 |
| `MODEL_NOT_FOUND` | terminal | HTTP 404 或未知模型 |
| `INVALID_INPUT` | terminal | HTTP 400/422 或任务参数非法 |
| `PROVIDER_CREDENTIAL_MISSING` | terminal（链内按可恢复跳过） | 未配置 API Key |
| `UPSTREAM_RESPONSE_INVALID` | terminal | HTML 200、空 body、`null`、非法 JSON 或缺字段 |
| `PROVIDER_INVALID_OUTPUT` | terminal | 返回成功但没有可用媒体 URL |
| `RETRY_LIMIT_EXCEEDED` / `TASK_BUDGET_EXCEEDED` | terminal | 链护栏触发 |
| `PROVIDER_COOLDOWN` | recoverable | 可选跨任务冷却跳过了该档 |
| `FAILED_REASON` | 继承最后一个原因 | 多档全部失败，原始原因在 `details.cause` |
| `NO_AVAILABLE_PROVIDER` | terminal | 目录中没有匹配的启用绑定 |

仅对 5xx、408、429、网络错误与超时重试（以及显式 opt-in 的场景，如 LLMS.BEST 通道不可用的 400）。其余 4xx、结构异常的 2xx 与调用方主动取消从不重试。支持 `Retry-After` 与有界抖动。

所有提交请求都是 POST，每次尝试都是真实付费调用：上游 5xx 或超时窗口内，一个任务可能被重复计费。在客户端设置 `retry: { idempotentOnly: true }` 可让非幂等请求只发送一次：GET 照常重试；POST/PUT/PATCH 在结果未知（5xx/408、超时、网络错误）时失败会带上 `requestOutcomeUnknown` 标记，链路不再把它重投给下一档供应商。默认关闭——不设置该选项时行为完全不变。没有客户端幂等键时，上游"已入队仍回 5xx"的场景无法彻底根治，局限见 [docs/errors.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md)。

完整表格、attempt 账本与用量事件说明见 [docs/errors.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md)。

插件自带另一份 omniweave 时抛出的错误同样能被识别：每个 `ProviderError` 都带进程级品牌，`isProviderError()` 另外接受严格结构兜底，`toProviderError()` 会重建本地实例并保留原 `code` 与 `recoverability`。详见[跨副本错误](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md#errors-from-another-copy-of-omniweave)。

## 与其他方案对比

|  | **omniweave** | **Vercel AI SDK**（`ai` 7.1.21） | **LiteLLM**（`litellm` 1.115.1） |
| --- | --- | --- | --- |
| 形态 | TypeScript 库，零运行时依赖 | TypeScript 库 | Python 网关/代理 |
| 媒体侧重 | 图片、视频、TTS 的异步任务生命周期 | 视频生成为实验性功能（`experimental_generateVideo`） | 以 OpenAI 形状为中心的媒体端点 |
| 多供应商降级 | 内建、进程内、单任务预算与尝试账本 | `customProvider.fallbackProvider` 是模型解析回退，不是单任务媒体降级链 | 路由层在 `num_retries` 之后降级，受 `max_fallbacks`（默认 5）限制；加权同等部署转投仅异步入口生效 |
| 受理后远端失败再转投 | `runTask` 中可选（默认关闭），从下一档续跑 | 已查阅的视频文档未描述 | 未描述「受理后轮询失败再转投」；改为「可能已创建成功的 create 只发送一次」（v1.113.0 起；视频 create 自 v1.116.0 起） |
| 跨任务 provider 冷却 | 可选、进程内内存（默认关闭） | 已查阅文档未描述 | `allowed_fails` / `cooldown_time`；routing 页面注明生产环境可用 Redis 记录冷却与用量 |
| 提交 → 轮询 → 取消 | 一等公民（`runTask`） | 媒体场景未标准化 | 由网关或异步客户端处理 |
| 上游诊断 | HTML/空/`null`/缺字段错误带状态、content-type、URL 与前 80 字节 | 各 provider 自行处理 | 代理与日志层 |
| NestJS | 可选 `omniweave/nest` 适配层 | 无内建 | 独立进程 |
| 生态与 provider 数量 | 聚焦（6 家内置 + 插件） | 非常大 | 非常大 |

上表竞品结论只记录 2026-12-28 实际读到这些页面的内容（ego-lite 浏览器会话 + Node `fetch`）：[LiteLLM routing](https://docs.litellm.ai/docs/routing)、[LiteLLM fallbacks](https://docs.litellm.ai/docs/proxy/reliability)、[AI SDK video generation](https://ai-sdk.dev/docs/ai-sdk-core/video-generation)、[AI SDK provider management](https://ai-sdk.dev/docs/ai-sdk-core/provider-management)。版本经 PyPI（`litellm` 1.115.1）与 npm（`ai` 7.1.21）核对。「未描述」只表示这些页面没有记录该行为，不代表不支持。

### 什么时候适合用，什么时候不适合

**适合**

- NestJS / Node 服务，需要把一个逻辑媒体模型路由到多个供应商，并用单任务 `budgetPoints` 设上限、用 `usageRecorder` 记账。
- 队列 worker，需要「提交 → 轮询 → 取消」以及类型化的终态错误，而不是解析字符串。
- 离线测试：`omniweave/testing` 提供确定性的 provider 与 fetch 替身，不需要密钥和网络。

**不适合**

- 文本、对话与 Agent/工具流：请用 [Vercel AI SDK](https://ai-sdk.dev/docs/ai-sdk-core/provider-management) 的语言模型核心。
- 跨语言共享网关、带 Redis 配额的统一限流与冷却：请用 [LiteLLM](https://docs.litellm.ai/docs/routing)。
- 只接单一供应商、不需要降级：厂商 SDK 更简单，这层降级链没有存在意义。

最小可运行路径：[examples/mock-quickstart.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/mock-quickstart.ts)（降级 + 轮询 + 用量，无需密钥）、[examples/failover-and-cooldown.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/failover-and-cooldown.ts) 与 [examples/custom-provider-budget-usage.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/custom-provider-budget-usage.ts)（手写 provider、`budgetPoints`、`usageRecorder`）。

## 示例与文档

- [examples/mock-quickstart.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/mock-quickstart.ts) — 离线体验降级 + 轮询 + 用量记录
- [examples/quickstart-image.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-image.ts) — 真实同步图片生成
- [examples/quickstart-video-chain.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/quickstart-video-chain.ts) — 真实两档异步视频降级链
- [examples/failover-and-cooldown.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/failover-and-cooldown.ts) — 离线体验「受理后远端失败转投」与「跨任务冷却」
- [examples/custom-provider-budget-usage.ts](https://github.com/YIbaikaishui/omniweave/blob/main/examples/custom-provider-budget-usage.ts) — 手写 provider + `budgetPoints` + `usageRecorder`
- [docs/providers.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/providers.md) — Provider 能力、选项与注意事项
- [docs/errors.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/errors.md) — 错误码、重试规则、链结果与用量事件
- [docs/configuration.md](https://github.com/YIbaikaishui/omniweave/blob/main/docs/configuration.md) — 凭据、目录 Schema、路由、任务执行器与 NestJS 适配
- [CHANGELOG.md](CHANGELOG.md) — 版本记录
- [CONTRIBUTING.md](https://github.com/YIbaikaishui/omniweave/blob/main/CONTRIBUTING.md) — 开发流程与约定
- [SECURITY.md](https://github.com/YIbaikaishui/omniweave/blob/main/SECURITY.md) — 漏洞报告与远端素材安全说明

## 商标与免责声明

omniweave 是独立开源项目，与仓库中提及的任何供应商均无关联、背书或赞助关系。Ark、Doubao、Seedance、Wanx、Qwen、DashScope、MiniMax、SenseNova、Agnes、LLMS.BEST、Veo、Kling、HappyHorse、GPT-Image 等产品与模型名称均为其各自所有者的商标或注册商标，此处仅用于标识对应适配器所集成的服务。

`llms-best` 适配器面向第三方聚合/中转网关，标注为社区/实验性实现。模型标识与端点行为可能随上游变化，请自行评估所用供应商的服务条款。

## 许可证

[MIT](LICENSE) © omniweave contributors

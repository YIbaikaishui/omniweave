import { Module, type DynamicModule, type InjectionToken, type Provider } from '@nestjs/common';
import type { ProviderChain } from '../core/provider-chain';
import type { ProviderRegistry } from '../core/registry';
import {
  OMNIWEAVE_OPTIONS,
  OMNIWEAVE_PROVIDER_CHAIN,
  OMNIWEAVE_PROVIDER_REGISTRY,
} from './tokens';

export interface OmniweaveModuleOptions {
  /** Provider registry created in your application bootstrap (or another module). */
  registry: ProviderRegistry;
  /** Fallback chain created with explicit options. */
  chain: ProviderChain;
  /** Register the dynamic module globally (default false). */
  isGlobal?: boolean;
}

export interface OmniweaveModuleAsyncOptions {
  imports?: NonNullable<DynamicModule['imports']>;
  inject?: InjectionToken[];
  useFactory: (...args: unknown[]) => OmniweaveModuleOptions | Promise<OmniweaveModuleOptions>;
  isGlobal?: boolean;
}

/**
 * Optional NestJS adapter for omniweave.
 *
 * Build the framework-agnostic registry and chain yourself, then expose them through
 * this module:
 *
 * ```ts
 * const registry = ProviderRegistry.withBuiltins({ catalog });
 * const chain = new ProviderChain({ providers: registry, catalog });
 *
 * @Module({
 *   imports: [OmniweaveModule.forRoot({ registry, chain })],
 * })
 * export class AppModule {}
 * ```
 *
 * Inject `OMNIWEAVE_PROVIDER_CHAIN` or `OMNIWEAVE_PROVIDER_REGISTRY` where needed.
 */
@Module({})
export class OmniweaveModule {
  static forRoot(options: OmniweaveModuleOptions): DynamicModule {
    const providers: Provider[] = [
      { provide: OMNIWEAVE_OPTIONS, useValue: options },
      { provide: OMNIWEAVE_PROVIDER_REGISTRY, useValue: options.registry },
      { provide: OMNIWEAVE_PROVIDER_CHAIN, useValue: options.chain },
    ];
    return {
      module: OmniweaveModule,
      global: options.isGlobal ?? false,
      providers,
      exports: [OMNIWEAVE_OPTIONS, OMNIWEAVE_PROVIDER_REGISTRY, OMNIWEAVE_PROVIDER_CHAIN],
    };
  }

  static forRootAsync(options: OmniweaveModuleAsyncOptions): DynamicModule {
    const providers: Provider[] = [
      {
        provide: OMNIWEAVE_OPTIONS,
        useFactory: options.useFactory,
        inject: options.inject ?? [],
      },
      {
        provide: OMNIWEAVE_PROVIDER_REGISTRY,
        useFactory: (resolved: OmniweaveModuleOptions) => resolved.registry,
        inject: [OMNIWEAVE_OPTIONS],
      },
      {
        provide: OMNIWEAVE_PROVIDER_CHAIN,
        useFactory: (resolved: OmniweaveModuleOptions) => resolved.chain,
        inject: [OMNIWEAVE_OPTIONS],
      },
    ];
    return {
      module: OmniweaveModule,
      global: options.isGlobal ?? false,
      ...(options.imports ? { imports: options.imports } : {}),
      providers,
      exports: [OMNIWEAVE_OPTIONS, OMNIWEAVE_PROVIDER_REGISTRY, OMNIWEAVE_PROVIDER_CHAIN],
    };
  }
}

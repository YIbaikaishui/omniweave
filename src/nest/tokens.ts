/**
 * Legacy compatibility tokens.
 *
 * The framework-agnostic core does not inject these symbols. They are exported so
 * existing NestJS hosts can keep `useExisting` bindings while migrating to the
 * explicit-options core API, and so new adapters can follow the same naming.
 */
export const PROVIDER_CONFIG_PORT = Symbol('PROVIDER_CONFIG_PORT');
export const PROVIDER_MODEL_CONFIG_PORT = Symbol('PROVIDER_MODEL_CONFIG_PORT');
export const LLM_PROVIDER_CONFIG_PORT = Symbol('LLM_PROVIDER_CONFIG_PORT');
export const AUDIO_MODEL_CONFIG_PORT = Symbol('AUDIO_MODEL_CONFIG_PORT');
export const GENERATION_USAGE_RECORDER_PORT = Symbol('GENERATION_USAGE_RECORDER_PORT');

/** Tokens provided by {@link OmniweaveModule}. */
export const OMNIWEAVE_OPTIONS = Symbol('OMNIWEAVE_OPTIONS');
export const OMNIWEAVE_PROVIDER_REGISTRY = Symbol('OMNIWEAVE_PROVIDER_REGISTRY');
export const OMNIWEAVE_PROVIDER_CHAIN = Symbol('OMNIWEAVE_PROVIDER_CHAIN');
/** Short alias for {@link OMNIWEAVE_PROVIDER_CHAIN}. */
export const OMNIWEAVE_CHAIN = OMNIWEAVE_PROVIDER_CHAIN;

export interface ParsedProviderTaskId {
  providerName: string;
  taskId: string;
}

export function buildProviderTaskId(providerName: string, taskId: string): string {
  return `${providerName}:${taskId}`;
}

export function parseProviderTaskId(
  providerTaskId: string | null | undefined,
): ParsedProviderTaskId | null {
  if (!providerTaskId) return null;
  const separatorIndex = providerTaskId.indexOf(':');
  if (separatorIndex <= 0 || separatorIndex === providerTaskId.length - 1) {
    return null;
  }
  return {
    providerName: providerTaskId.slice(0, separatorIndex),
    taskId: providerTaskId.slice(separatorIndex + 1),
  };
}

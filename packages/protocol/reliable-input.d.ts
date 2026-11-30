export function newMessageId(): string;
export function missingFolderNote(path: string): string;
export function retryableDelivery(error: unknown): boolean;
export function isLegacyInputReceipt(reply: unknown): boolean;
export function numberedDeliveryEnabled(rpc: (method: string, params: Record<string, never>, timeout: number) => Promise<unknown>,
  timeout?: number): Promise<boolean>;
export function reliableInput<T>(rpc: (method: string, params: any, timeout: number) => Promise<T>, params: any,
  options?: { messageId?: string; timeout?: number; onRetry?: (messageId: string) => void; sleep?: (ms: number) => Promise<void>; allowLegacyInput?: boolean; legacy?: boolean }): Promise<T>;

import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError, ErrorCode } from '../errors.js';

// The signal of the tool call being served. A client cancels a call when its user stops waiting; work done after
// that reaches nobody and still costs the SmartUI servers, so requests and waits check it.
const current = new AsyncLocalStorage<AbortSignal>();

export function duringCall<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  return signal ? current.run(signal, work) : work();
}

export function callSignal(): AbortSignal | undefined {
  return current.getStore();
}

export function stopIfCancelled(): void {
  if (current.getStore()?.aborted) throw new AppError(ErrorCode.Cancelled, 'The call was cancelled by the client.');
}

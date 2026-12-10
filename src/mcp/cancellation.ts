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

// A rejected promise when this caller's call is already cancelled, else null: a shared/deduped fetch checks this before starting.
export function cancelledIfAborted<T>(): Promise<T> | null {
  return current.getStore()?.aborted ? Promise.reject(new AppError(ErrorCode.Cancelled, 'The call was cancelled by the client.')) : null;
}

// Run work with no call signal in scope. Used for a fetch shared between several calls (a deduped cache): it must
// not be tied to one caller's cancellation, or cancelling that caller would abort the others' fetch too.
export function detached<T>(work: () => T): T {
  return current.exit(work);
}

// Resolve with the shared promise, but stop waiting if this caller's own call is cancelled first. The shared promise
// keeps running for the other waiters; only this caller gives up.
export function raceCancel<T>(promise: Promise<T>): Promise<T> {
  const signal = current.getStore();
  if (!signal) return promise;
  const cancelled = (): AppError => new AppError(ErrorCode.Cancelled, 'The call was cancelled by the client.');
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    const done = (): void => signal.removeEventListener('abort', onAbort);
    promise.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error as Error);
      },
    );
  });
}

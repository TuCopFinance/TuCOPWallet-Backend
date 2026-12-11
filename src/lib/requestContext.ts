import { AsyncLocalStorage } from 'async_hooks'

export interface RequestContext {
  requestId: string
}

const storage = new AsyncLocalStorage<RequestContext>()

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn)
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId
}

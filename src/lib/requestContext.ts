import { AsyncLocalStorage } from 'async_hooks'

export interface RequestContext {
  requestId: string
  edgeRequestId?: string
  // Public end-user IP (null when private or absent), for calls made on the
  // user's behalf while serving this request.
  clientIp?: string | null
}

const storage = new AsyncLocalStorage<RequestContext>()

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn)
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore()
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId
}

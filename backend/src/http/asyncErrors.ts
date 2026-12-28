import type { RequestHandler } from 'express';

/**
 * Express 4 ignores what a handler returns. When an async handler without its
 * own try/catch rejects, nobody handles the rejection: the request hangs, and
 * Node ends the process on the unhandled rejection. One failed query then takes
 * the server down for everyone.
 *
 * `forwardRejections` passes such a rejection to `next`, so it ends in the
 * app's error handler like any other error. For a router it covers everything
 * registered on it so far, nested routers included. mountRoutes applies it to
 * every entry of the route registry, so a route needs no try/catch just to be
 * safe. (Express 5 does the same on its own.)
 *
 * It cannot see work a handler starts and does not await. A `void work()` still
 * needs its own `.catch`.
 */
export function forwardRejections(handler: RequestHandler): RequestHandler {
  if (isRouter(handler)) {
    guardLayers(handler.stack);
    return handler;
  }
  // Express recognises an error handler by its four parameters.
  if (handler.length > 3) return handler;

  return function guarded(this: unknown, req, res, next) {
    const result: unknown = handler.call(this, req, res, next);
    if (result instanceof Promise) {
      result.catch((err: unknown) => {
        // `next(undefined)` would mean "carry on with the next handler".
        next(err ?? new Error('route handler rejected without a reason'));
      });
    }
    return result;
  };
}

/** The parts of Express's router layers used here. */
interface Layer {
  handle: RequestHandler;
  /** Set on a layer made by `router.get(...)` and friends: its handlers. */
  route?: { stack: Layer[] };
}

function isRouter(handler: RequestHandler): handler is RequestHandler & { stack: Layer[] } {
  return Array.isArray((handler as { stack?: unknown }).stack);
}

function guardLayers(layers: Layer[]): void {
  for (const layer of layers) {
    if (layer.route) guardLayers(layer.route.stack);
    else layer.handle = forwardRejections(layer.handle);
  }
}

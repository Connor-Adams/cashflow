import express, { type RequestHandler } from 'express';

const DEFAULT_LIMIT = '2mb';

/**
 * Paths that accept a larger body than the default. The global parser runs
 * before authentication, so it leaves these alone and the route parses the body
 * itself with `largeJsonBody`, after it knows who is asking. Exact match: any
 * other spelling of the path keeps the default limit.
 */
const LARGE_BODY_PATHS = new Set(['/api/sync/restore', '/api/sync/restore/preview']);

const defaultParser = express.json({ limit: DEFAULT_LIMIT });

/** The app-wide JSON body parser. */
export const jsonBody: RequestHandler = (req, res, next) => {
  if (LARGE_BODY_PATHS.has(req.path)) next();
  else defaultParser(req, res, next);
};

/** JSON parser for one of the LARGE_BODY_PATHS. Mount it behind every check that
 *  can turn the caller away. */
export function largeJsonBody(limitBytes: number): RequestHandler {
  return express.json({ limit: limitBytes });
}

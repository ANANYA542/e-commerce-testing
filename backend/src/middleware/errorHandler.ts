import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export function notFoundRoute(_req: Request, _res: Response, next: NextFunction) {
  next(new AppError('NOT_FOUND', 'Route not found'));
}

/** Converts every error into the envelope from backend-spec §4 (D-08). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  let appErr: AppError;
  if (err instanceof AppError) {
    appErr = err;
  } else if (isBodyParserError(err)) {
    appErr = new AppError('VALIDATION_ERROR', err.type === 'entity.too.large' ? 'Request body too large' : 'Malformed JSON body');
  } else {
    logger.error({ err, requestId: req.id }, 'Unhandled error');
    appErr = new AppError('INTERNAL', 'Something went wrong');
  }

  res.status(appErr.status).json({
    error: {
      code: appErr.code,
      message: appErr.message,
      ...(appErr.details ? { details: appErr.details } : {}),
      requestId: req.id,
    },
  });
}

function isBodyParserError(err: unknown): err is { type: string } {
  return typeof err === 'object' && err !== null && typeof (err as { type?: unknown }).type === 'string' &&
    ['entity.parse.failed', 'entity.too.large', 'encoding.unsupported', 'charset.unsupported'].includes((err as { type: string }).type);
}

import type { NextFunction, Request, Response } from 'express';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Strictly enforce `Content-Type: application/json` on POST, PUT, and PATCH
 * requests. Any other content type (e.g. form-encoded) is rejected with 415.
 */
export function requireJsonContentType(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const contentType = req.headers['content-type'];
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();

  if (mediaType !== 'application/json') {
    res.status(415).json({
      error: 'Unsupported Media Type',
      message: 'Content-Type must be application/json',
    });
    return;
  }

  next();
}

export default requireJsonContentType;

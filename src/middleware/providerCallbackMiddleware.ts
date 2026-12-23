import { Request, Response, NextFunction } from 'express';
import { ProviderCallbackSignatureService } from '../services/providerCallbackSignatureService';

export type ProviderName = 'mtn' | 'airtel' | 'orange';

const SUPPORTED_PROVIDERS: ProviderName[] = ['mtn', 'airtel', 'orange'];

function extractSignature(req: Request): string | undefined {
  const headerSignature =
    req.headers['x-provider-signature'] ??
    req.headers['x-signature'] ??
    req.headers['x-callback-signature'];

  if (typeof headerSignature === 'string' && headerSignature.trim().length > 0) {
    return headerSignature.trim();
  }

  const bodySignature = (req.body as Record<string, unknown> | undefined)?.signature;
  if (typeof bodySignature === 'string' && bodySignature.trim().length > 0) {
    return bodySignature.trim();
  }

  return undefined;
}

function extractRawPayload(req: Request): string {
  if (typeof (req as Request & { rawBody?: string }).rawBody === 'string') {
    return (req as Request & { rawBody?: string }).rawBody as string;
  }
  if (typeof req.body === 'string') {
    return req.body;
  }
  return JSON.stringify(req.body ?? {});
}

export function verifyProviderCallbackSignature(provider: ProviderName) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!SUPPORTED_PROVIDERS.includes(provider)) {
      res.status(400).json({ error: 'Unsupported provider' });
      return;
    }

    const signature = extractSignature(req);
    if (!signature) {
      res.status(401).json({ error: 'Missing callback signature' });
      return;
    }

    try {
      const payload = extractRawPayload(req);
      const isValid = await ProviderCallbackSignatureService.verifySignature(
        provider,
        payload,
        signature,
      );

      if (!isValid) {
        res.status(401).json({ error: 'Invalid callback signature' });
        return;
      }

      next();
    } catch (error) {
      res.status(401).json({ error: 'Callback signature verification failed' });
    }
  };
}

export const mtnCallbackSignatureMiddleware = verifyProviderCallbackSignature('mtn');
export const airtelCallbackSignatureMiddleware = verifyProviderCallbackSignature('airtel');
export const orangeCallbackSignatureMiddleware = verifyProviderCallbackSignature('orange');

export function providerCallbackSignatureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const provider = (req.params?.provider ?? req.body?.provider) as ProviderName | undefined;

  if (!provider || !SUPPORTED_PROVIDERS.includes(provider)) {
    res.status(400).json({ error: 'Unsupported provider' });
    return;
  }

  void verifyProviderCallbackSignature(provider)(req, res, next);
}

import { Request, Response, NextFunction } from "express";
import {
  consumePasswordChangeSlot,
  PASSWORD_CHANGE_LIMIT_WINDOW_MS,
} from "../services/userService";

/**
 * Express guard for password-change endpoints: allows one change per user
 * per hour (see `consumePasswordChangeSlot`). Mount after `requireAuth`.
 */
export async function passwordChangeRateLimiter(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const { allowed, retryAfterSeconds } = await consumePasswordChangeSlot(userId);
  if (!allowed) {
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({
      error: "TOO_MANY_PASSWORD_CHANGES",
      message: `Password can only be changed once every ${
        PASSWORD_CHANGE_LIMIT_WINDOW_MS / 60000
      } minutes. Please try again later.`,
      retryAfter: retryAfterSeconds,
    });
  }

  next();
}

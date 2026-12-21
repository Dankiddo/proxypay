import { Router, Request, Response } from "express";
import { z } from "zod";
import { ReferralModel } from "../models/referral";

const router = Router();
const referralModel = new ReferralModel();

// ---------------------------------------------------------------------------
// Validation schemas — #1070: validate all request bodies against a schema
// ---------------------------------------------------------------------------

const generateSchema = z.object({
  userId: z.string().uuid({ message: "userId must be a valid UUID" }),
});

const useSchema = z.object({
  userId: z.string().uuid({ message: "userId must be a valid UUID" }),
  referral_code: z
    .string()
    .min(1, "referral_code is required")
    .max(64, "referral_code must be 64 characters or fewer"),
});

// Generate a referral code for a user (idempotent)
router.post("/generate", async (req: Request, res: Response) => {
  const parsed = generateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }

  const { userId } = parsed.data;
  try {
    // Only one code per user
    let referral = await referralModel.findByCode(userId);
    if (!referral) {
      referral = await referralModel.createReferral(userId);
    }
    res.json({ referral_code: referral.referral_code });
  } catch (error) {
    res
      .status(500)
      .json({ error: error instanceof Error ? error.message : "Unknown error" });
  }
});

// Use a referral code during signup
router.post("/use", async (req: Request, res: Response) => {
  const parsed = useSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Validation failed",
      details: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }

  const { userId, referral_code } = parsed.data;
  try {
    // Validate code
    const ref = await referralModel.findByCode(referral_code);
    if (!ref || ref.user_id === userId)
      return res
        .status(400)
        .json({ error: "Invalid or self-referral code" });
    // Prevent double-spend
    if (await referralModel.hasUsedReferral(userId))
      return res.status(400).json({ error: "Referral already used" });
    // Create referral record for referee
    await referralModel.createReferral(userId, ref.user_id);
    // Grant rewards (fee-free volume logic placeholder)
    await referralModel.markRewardGranted(ref.id);
    res.json({ message: "Referral applied, rewards granted" });
  } catch (error) {
    res
      .status(500)
      .json({ error: error instanceof Error ? error.message : "Unknown error" });
  }
});

export default router;

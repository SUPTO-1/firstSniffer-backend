import { z } from 'zod';
import {
  idParamSchema,
  masterListQuerySchema,
  positiveInt,
} from '../_shared/validation';

export const listCouponQuerySchema = masterListQuerySchema.extend({
  isActive: z.enum(['true', 'false']).optional(),
  type: z.enum(['fixed', 'percentage']).optional(),
});

export const couponIdParamSchema = idParamSchema;

/**
 * The shape of a coupon payload.
 *
 * Kept as a plain object schema (not a `superRefine` effect) so
 * `updateCouponSchema` can derive from it with `.partial()`.
 */
const couponShape = {
  code: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[A-Z0-9_-]+$/, 'Uppercase letters, numbers, underscores and dashes only')
    .transform((s) => s.toUpperCase()),
  type: z.enum(['fixed', 'percentage']),
  value: z.coerce.number().min(0),
  minPurchase: z.coerce.number().min(0).optional(),
  /**
   * The cap on the discount, in taka.
   *
   * `null` is accepted and means "no cap" — the admin's form sends it
   * when the field is left empty, so a cap that is REMOVED is
   * distinguishable from one that was never set. (The evaluation
   * distinguishes `null` from `0` too: a cap of 0 means a zero
   * discount, not an uncapped one.)
   */
  maxDiscount: z.coerce.number().min(0).nullable().optional(),
  expiresAt: z.coerce.date().optional(),
  usageLimit: positiveInt,
  /**
   * How many times ONE customer may redeem this coupon. Omit or send
   * `null` for unlimited per customer.
   */
  perUserLimit: z.coerce.number().int().min(1).nullable().optional(),
  isActive: z.boolean().optional(),
};

/**
 * A percentage discount above 100 is a free order.
 *
 * The schema used to accept any value, and the calculation clamped the
 * RESULT to the subtotal — so a "150%" coupon silently became a
 * 100%-off coupon with no error and no warning. The admin saw "150%"
 * in the list and had no idea.
 */
function checkPercentageCap(
  data: { type?: string; value?: number },
  ctx: z.RefinementCtx
): void {
  if (data.type === 'percentage' && typeof data.value === 'number' && data.value > 100) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['value'],
      message: 'A percentage discount cannot exceed 100',
    });
  }
}

export const createCouponSchema = z
  .object(couponShape)
  .strict()
  .superRefine(checkPercentageCap);

export const updateCouponSchema = z
  .object(couponShape)
  .strict()
  .partial()
  .superRefine(checkPercentageCap);

export const couponActiveToggleSchema = z
  .object({ isActive: z.boolean() })
  .strict();

export const validateCouponQuerySchema = z
  .object({
    code: z.string().trim().min(1).max(40),
    subtotal: z.coerce.number().min(0),
  })
  .strict();
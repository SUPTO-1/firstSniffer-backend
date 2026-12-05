import { z } from 'zod';
import { idParamSchema } from '../_shared/validation';

/**
 * The shape of a shipping option payload.
 *
 * Kept as a plain object schema (not a `superRefine` effect) so
 * `updateShippingOptionSchema` can derive from it with `.partial()`.
 */
const shippingOptionShape = {
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(80, 'Name is too long'),
  /**
   * The delivery charge. `min(0)` allows a genuinely free option.
   * A NEGATIVE price is rejected — it would make the order total smaller
   * than the goods, which is not a discount, it is a misconfiguration.
   */
  price: z.coerce.number().min(0, 'Price cannot be negative'),
  description: z.string().trim().max(200, 'Description is too long').optional(),
  isActive: z.boolean().optional(),
  displayOrder: z.coerce.number().int().min(0).optional(),
};

export const createShippingOptionSchema = z.object(shippingOptionShape).strict();

export const updateShippingOptionSchema = z
  .object(shippingOptionShape)
  .partial()
  .strict();

export const shippingOptionIdParamSchema = idParamSchema;

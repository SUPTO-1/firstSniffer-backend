import { z } from 'zod';
import { idParamSchema } from '../_shared/validation';

/**
 * The shape of an advance option payload.
 *
 * Kept as a plain object schema (not a `superRefine` effect) so
 * `updateAdvanceOptionSchema` can derive from it with `.partial()`.
 */
const advanceOptionShape = {
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(80, 'Name is too long'),
  /**
   * The advance percentage.
   *
   * `0` IS VALID — it means "pay the whole amount up front". The legacy
   * Settings rule has the opposite meaning for 0 ("no advance at all"),
   * which is why the snapshot carries a separate `payFullAmount` flag.
   *
   * A NEGATIVE or >100 percentage is rejected — it would make the
   * advance nonsense. A FRACTION is rejected too: the admin's options
   * are whole percentages ("30%", not "33.5%").
   */
  percent: z.coerce
    .number()
    .int('Percentage must be a whole number')
    .min(0, 'Percentage cannot be negative')
    .max(100, 'Percentage cannot be more than 100'),
  description: z.string().trim().max(200, 'Description is too long').optional(),
  isActive: z.boolean().optional(),
  displayOrder: z.coerce.number().int().min(0).optional(),
};

export const createAdvanceOptionSchema = z.object(advanceOptionShape).strict();

export const updateAdvanceOptionSchema = z
  .object(advanceOptionShape)
  .partial()
  .strict();

export const advanceOptionIdParamSchema = idParamSchema;

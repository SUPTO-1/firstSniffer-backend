import { z } from 'zod';
import { idParamSchema } from '../_shared/validation';

/**
 * The shape of an announcement payload.
 *
 * Kept as a plain object schema (not a `superRefine` effect) so
 * `updateAnnouncementSchema` can derive from it with `.partial()`.
 *
 * The title is the WHOLE announcement — there is no body and no link.
 */
const announcementShape = {
  title: z
    .string()
    .trim()
    .min(2, 'Title must be at least 2 characters')
    .max(160, 'Title is too long'),
  isActive: z.boolean().optional(),
  displayOrder: z.coerce.number().int().min(0).optional(),
  speed: z.enum(['slow', 'medium']).optional(),
};

export const createAnnouncementSchema = z.object(announcementShape).strict();

export const updateAnnouncementSchema = z
  .object(announcementShape)
  .partial()
  .strict();

export const announcementIdParamSchema = idParamSchema;

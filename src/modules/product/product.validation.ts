import { z } from 'zod';
import { MAX_PRODUCT_FAQS } from './product.interface';
import {
  fileIdLike,
  idParamSchema,
  masterListQuerySchema,
  nonNegativeInt,
  objectId,
  productSizeEnum,
  slugLike,
} from '../_shared/validation';

const imageSchema = z.object({
  url: z.string().trim().min(1).max(500),
  fileId: fileIdLike,
  alt: z.string().trim().max(200).optional().default(''),
});

const variantSchema = z.object({
  size: productSizeEnum,
  price: z.coerce.number().min(0, 'Price must be ≥ 0'),
  /** Admin toggle for the selling size. Absent means active. */
  isActive: z.boolean().optional().default(true),
});

const notesBlockSchema = z.object({
  top: z.array(objectId).optional().default([]),
  middle: z.array(objectId).optional().default([]),
  base: z.array(objectId).optional().default([]),
});

const performanceSchema = z.object({
  longevity: z
    .enum(['low', 'moderate', 'long-lasting', 'eternal'])
    .optional()
    .default('moderate'),
  projection: z
    .enum(['soft', 'moderate', 'strong', 'beast-mode'])
    .optional()
    .default('moderate'),
  versatility: z
    .enum(['niche', 'moderate', 'versatile'])
    .optional()
    .default('moderate'),
});

/**
 * One question-and-answer pair on a product.
 *
 * A row with a question but no answer is rejected rather than silently
 * dropped — the seller should know their row is half finished instead of
 * discovering it as a missing accordion on the storefront.
 */
const faqSchema = z.object({
  question: z.string().trim().min(3, 'Question must be at least 3 characters').max(200, 'Question is too long'),
  answer: z.string().trim().min(3, 'Answer must be at least 3 characters').max(1200, 'Answer is too long'),
});

/**
 * The product's FAQ list — at most three pairs.
 *
 * The cap is a product rule, so it is enforced at the API edge. The admin
 * UI prevents a fourth row from being added at all; this is the backstop
 * for anything that reaches the API by another route.
 */
const faqListSchema = z
  .array(faqSchema)
  .max(MAX_PRODUCT_FAQS, `A product can have at most ${MAX_PRODUCT_FAQS} FAQs`)
  .optional()
  .default([]);

const baseFields = {
  name: z.string().trim().min(2).max(120),
  slug: slugLike.optional(),
  description: z.string().trim().max(4000).optional().default(''),
  /* The name of the perfume this one duplicates. Plain text — never a link. */
  dupeOf: z.string().trim().max(120).optional().default(''),
  brand: objectId,
  genres: z.array(objectId).optional().default([]),
  notes: notesBlockSchema.optional(),
  faqs: faqListSchema,
  gender: z.enum(['masculine', 'feminine', 'unisex']).optional().default('unisex'),
  seasons: z.array(objectId).optional().default([]),
  occasions: z.array(objectId).optional().default([]),
  weathers: z.array(objectId).optional().default([]),
  times: z.array(objectId).optional().default([]),
  performance: performanceSchema.optional(),
  images: z.array(imageSchema).optional().default([]),
  variants: z.array(variantSchema).min(1, 'At least one variant is required'),
  defaultAtomizer: objectId.optional(),
  aliases: z.array(z.string().trim().max(120)).optional().default([]),
  featured: z.boolean().optional().default(false),
  bestSelling: z.boolean().optional().default(false),
  topRated: z.boolean().optional().default(false),
  newArrival: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  /* Product-level inventory settings (D4 — embedded on Product). */
  safetyBufferMl: z.coerce.number().int().min(0).optional().default(0),
  lowStockThresholdMl: z.coerce.number().int().min(0).optional().default(30),
};

export const createProductSchema = z.object(baseFields).strict();

const updateFields = {
  name: z.string().trim().min(2).max(120).optional(),
  slug: slugLike.optional(),
  description: z.string().trim().max(4000).optional(),
  /* The name of the perfume this one duplicates. Plain text — never a link. */
  dupeOf: z.string().trim().max(120).optional(),
  brand: objectId.optional(),
  genres: z.array(objectId).optional(),
  notes: notesBlockSchema.optional(),
  faqs: faqListSchema,
  gender: z.enum(['masculine', 'feminine', 'unisex']).optional(),
  seasons: z.array(objectId).optional(),
  occasions: z.array(objectId).optional(),
  weathers: z.array(objectId).optional(),
  times: z.array(objectId).optional(),
  performance: performanceSchema.optional(),
  images: z.array(imageSchema).optional(),
  variants: z.array(variantSchema).min(1, 'At least one variant is required').optional(),
  defaultAtomizer: objectId.optional(),
  aliases: z.array(z.string().trim().max(120)).optional(),
  featured: z.boolean().optional(),
  bestSelling: z.boolean().optional(),
  topRated: z.boolean().optional(),
  newArrival: z.boolean().optional(),
  isActive: z.boolean().optional(),
  /* Product-level inventory settings (D4 — embedded on Product). */
  safetyBufferMl: z.coerce.number().int().min(0).optional(),
  lowStockThresholdMl: z.coerce.number().int().min(0).optional(),
};
export const updateProductSchema = z.object(updateFields).strict();

export const productIdParamSchema = idParamSchema;

export const updateProductImagesSchema = z
  .object({
    add: z.array(imageSchema).optional().default([]),
    remove: z.array(fileIdLike).optional().default([]),
    reorder: z.array(fileIdLike).optional().default([]),
  })
  .strict();

export const listProductQuerySchema = masterListQuerySchema.extend({
  brand: objectId.optional(),
  gender: z.enum(['masculine', 'feminine', 'unisex']).optional(),
  isActive: z.enum(['true', 'false']).optional(),
  featured: z.enum(['true', 'false']).optional(),
  bestSelling: z.enum(['true', 'false']).optional(),
  topRated: z.enum(['true', 'false']).optional(),
  newArrival: z.enum(['true', 'false']).optional(),
  seasons: z.string().optional(),
  occasions: z.string().optional(),
  weathers: z.string().optional(),
  times: z.string().optional(),
  genres: z.string().optional(),
  includeDeleted: z.enum(['true', 'false']).optional(),
});

// re-export for callers
export { nonNegativeInt, productSizeEnum };

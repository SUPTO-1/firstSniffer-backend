import { z } from 'zod';

/** Optional URL — accepts empty string OR a valid URL. Used by ImageKit URLs. */
const optionalUrl = z
  .union([z.literal(''), z.string().trim().url('Must be a valid URL')])
  .optional();

const optionalString = z.string().trim().max(300).optional();

/** Uppercased 1-12 char prefix used in order numbers and invoice numbers. */
const prefixLike = z
  .string()
  .trim()
  .toUpperCase()
  .min(1)
  .max(12)
  .regex(/^[A-Z0-9-]+$/, 'Use uppercase letters, numbers, dashes only');

export const updateSettingsSchema = z
  .object({
    /* Store */
    storeName: z.string().trim().min(1).max(120).optional(),
    storeLogo: z
      .object({
        url: optionalUrl,
        fileId: z.string().trim().max(128).optional(),
      })
      .strict()
      .optional(),
    storeFavicon: z
      .object({
        url: optionalUrl,
        fileId: z.string().trim().max(128).optional(),
      })
      .strict()
      .optional(),

    /* Contact */
    contactEmail: z.string().trim().max(200).optional(),
    contactPhone: z.string().trim().max(40).optional(),
    contactAddress: z.string().trim().max(300).optional(),

    /* Social */
    socialFacebook: optionalString,
    socialInstagram: optionalString,
    socialTiktok: optionalString,
    socialYoutube: optionalString,

    /* Shipping */
    insideCtgCharge: z.coerce.number().min(0).optional(),
    outsideCtgCharge: z.coerce.number().min(0).optional(),
    freeShippingThreshold: z.coerce.number().min(0).optional(),

    /* Inventory defaults */
    defaultSafetyBufferMl: z.coerce.number().min(0).optional(),
    lowStockDefaultMl: z.coerce.number().min(0).optional(),

    /* Orders */
    orderNumberPrefix: prefixLike.optional(),
    invoicePrefix: prefixLike.optional(),

    /* Advance payment — store-wide, applies to every payment method */
    advancePaymentRequired: z.coerce.boolean().optional(),
    advancePaymentPercent: z.coerce.number().min(0).max(100).optional(),

    /* Homepage widget counts */
    featuredCount: z.coerce.number().int().min(1).max(50).optional(),
    newArrivalCount: z.coerce.number().int().min(1).max(50).optional(),
    bestSellerCount: z.coerce.number().int().min(1).max(50).optional(),
    topRatedCount: z.coerce.number().int().min(1).max(50).optional(),
    comboCount: z.coerce.number().int().min(1).max(50).optional(),

    /* Homepage banners */
    heroImage: z
      .object({
        url: optionalUrl,
        fileId: z.string().trim().max(128).optional(),
      })
      .strict()
      .optional(),
    discountImage: z
      .object({
        url: optionalUrl,
        fileId: z.string().trim().max(128).optional(),
      })
      .strict()
      .optional(),
    discountEnabled: z.coerce.boolean().optional(),
    /** Allow relative paths (`/products`) and full URLs. Empty string falls back to '/'. */
    discountCtaHref: z
      .string()
      .trim()
      .max(500)
      .optional(),

    /* Homepage hero copy — every field is admin-editable. Empty strings are
     * rejected so a blank field can never collapse the hero copy. */
    heroEyebrow: z.string().trim().min(1).max(80).optional(),
    heroHeadline: z.string().trim().min(1).max(120).optional(),
    heroSubheadline: z.string().trim().min(1).max(400).optional(),
    heroCtaLabel: z.string().trim().min(1).max(40).optional(),
    heroCtaHref: z.string().trim().min(1).max(500).optional(),
    heroPriceLabel: z.string().trim().min(1).max(40).optional(),
    heroPriceValue: z.string().trim().min(1).max(24).optional(),

    /* Homepage discount copy */
    discountEyebrow: z.string().trim().min(1).max(80).optional(),
    discountHeadline: z.string().trim().min(1).max(120).optional(),
    discountSubheadline: z.string().trim().min(1).max(400).optional(),
    discountCtaLabel: z.string().trim().min(1).max(40).optional(),

    /* Footer content */
    footerBlurb: z.string().trim().min(1).max(400).optional(),

    /**
     * The site-wide announcement is NOT a settings field any more.
     *
     * It was one title/body pair here, shown to the customer in a
     * modal. It now lives in its own collection
     * (`src/modules/announcement/`) so the admin can publish SEVERAL
     * of them and toggle each one — which a flat set of settings
     * scalars cannot express.
     *
     * The keys are dropped from this STRICT schema, so a request that
     * still sends the old fields is rejected rather than silently
     * accepted and dropped. That is deliberate: a stale client sending
     * `announcementTitle` should fail loudly, not quietly write a
     * field that no longer has any effect.
     */
  })
  .strict()
  .superRefine((data, ctx) => {
    /**
     * The advance invariant.
     *
     * The store cannot require an advance of 0% — the toggle would say
     * money is due up front while the percentage says none is. The
     * backend service enforces the same rule against the MERGED result,
     * so this is the first of two layers rather than the only one.
     */
    if (data.advancePaymentRequired === true && data.advancePaymentPercent === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['advancePaymentPercent'],
        message:
          'Advance payment percentage must be greater than 0 when advance payment is enabled',
      });
    }
  });

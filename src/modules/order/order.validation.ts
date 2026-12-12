import { z } from 'zod';
import {
  addressLineEnum,
  bdAreaEnum,
  bdDistrictEnum,
  idParamSchema,
  masterListQuerySchema,
  objectId,
  orderComboItemInput,
  orderItemInput,
  orderSourceEnum,
  paymentStatusEnum,
  shippingZoneEnum,
} from '../_shared/validation';
import { BD_MOBILE_REGEX } from '../user/user.constants';
import { DELIVERY_PARTNER_IDS } from '../deliveryPartner/deliveryPartner.service';

const shippingAddressInput = z
  .object({
    label: z.string().trim().max(40).optional(),
    district: bdDistrictEnum,
    area: bdAreaEnum,
    address: addressLineEnum,
  })
  .strict();

/* ----- List query ----- */
export const listOrderQuerySchema = masterListQuerySchema.extend({
  orderSource: orderSourceEnum.optional(),
  paymentStatus: paymentStatusEnum.optional(),
  orderStatus: z
    .enum([
      'pending',
      'confirmed',
      'processing',
      'shipped',
      'delivered',
      'cancelled',
      'returned',
    ])
    .optional(),
  customer: objectId.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export const orderIdParamSchema = idParamSchema;

/**
 * AT LEAST ONE LINE, OF EITHER KIND.
 *
 * An order can be made up of individual bottles, of combo bundles, or of
 * both. The rule is that it must contain SOMETHING to buy — not that it
 * must contain a product line.
 *
 * WHY THIS EXISTS
 * ---------------
 * The schema used to say `items.min(1)`. A customer whose bag held only
 * a bundle — which the storefront explicitly allows, and which the
 * order service handles correctly — was rejected with "At least one
 * line is required". The preview request 422'd (and the failure was
 * swallowed, so the customer saw a client-side estimate instead of the
 * real price), and the order itself 422'd with a toast.
 *
 * So the check is on the COMBINED list: at least one product line OR at
 * least one bundle. An order with neither is still rejected.
 */
const atLeastOneLine = (
  value: { items?: unknown[]; combos?: unknown[] },
  ctx: z.RefinementCtx
) => {
  const itemCount = Array.isArray(value.items) ? value.items.length : 0;
  const comboCount = Array.isArray(value.combos) ? value.combos.length : 0;
  if (itemCount === 0 && comboCount === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one line is required',
    });
  }
};

/* ----- Calculate (preview, no DB writes) ----- */
export const calculateOrderSchema = z
  .object({
    items: z.array(orderItemInput).default([]),
    combos: z.array(orderComboItemInput).optional(),
    /**
     * The id of the chosen shipping option. ONLY AN ID — there is
     * deliberately no price field for the client to fill in, so a
     * tampered request cannot change what the customer is charged. The
     * price is read from the `ShippingOption` document.
     */
    shippingOptionId: objectId.optional(),
    shippingZone: shippingZoneEnum.optional(),
    /**
     * The id of the delivery partner (courier) the customer chose.
     *
     * Validated against the KNOWN ids at the schema layer, so an
     * unknown courier is rejected with a 400 before any order work is
     * done. The partner never affects the price — it records WHO
     * carries the parcel.
     */
    deliveryPartnerId: z.enum(DELIVERY_PARTNER_IDS as [string, ...string[]]).optional(),
    couponCode: z
      .string()
      .trim()
      .toUpperCase()
      .max(40)
      .optional()
      .or(z.literal('').transform(() => undefined)),
  })
  .strict()
  .superRefine(atLeastOneLine);

/* ----- Create order ----- */

/**
 * Guest buyer details supplied by an anonymous storefront visitor.
 *
 * `phone` is REQUIRED (it is the only way to reach a guest for delivery,
 * and the key used to find their guest user record). `email` is optional.
 */
const guestInfoInput = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    phone: z
      .string()
      .trim()
      .regex(BD_MOBILE_REGEX, 'Enter a valid Bangladeshi mobile (e.g. 01712345678)'),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .max(200)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    label: z.string().trim().max(40).optional(),
    district: bdDistrictEnum,
    area: bdAreaEnum,
    address: addressLineEnum,
  })
  .strict();

export const createOrderSchema = z
  .object({
    /**
     * The customer account the order belongs to. Optional — a guest order
     * omits it and supplies `guestInfo` instead.
     */
    customer: objectId.optional(),
    /**
     * Guest buyer details. Present only on anonymous checkout orders.
     */
    guestInfo: guestInfoInput.optional(),
    orderSource: orderSourceEnum.default('manual'),
    items: z.array(orderItemInput).default([]),
    combos: z.array(orderComboItemInput).optional(),
    shippingAddress: shippingAddressInput,
    /**
     * The delivery zone the customer was QUOTED.
     *
     * WHY THIS EXISTS: the checkout page prices the cart from the delivery
     * zone the customer picked (a radio: "Inside Chattogram" / "All other
     * districts"), and the order-preview endpoint prices it from that same
     * zone. But without this field the order-creation path had to RE-DERIVE
     * the zone from the district string in the address — and the two can
     * disagree, because the checkout has TWO independent controls (a zone
     * radio AND a city dropdown).
     *
     * A customer who ticked "Inside Chattogram" but whose city is Dhaka
     * was quoted ৳60 delivery and charged ৳120. Since the advance is a
     * share of the total, they were also told to send a different advance
     * than the order recorded — which then failed manual payment
     * verification as an under-paid order.
     *
     * So the customer's actual choice travels with the order, and the
     * server charges them what they were quoted.
     *
     * Optional: admin-entered orders have no zone radio, and those fall
     * back to deriving the zone from the district.
     */
    shippingZone: shippingZoneEnum.optional(),
    /**
     * The id of the chosen shipping option. ONLY AN ID — the price comes
     * from the database. Optional because an admin entering an order by
     * hand has no delivery radio and falls back to the zone.
     */
    shippingOptionId: objectId.optional(),
    /**
     * The id of the delivery partner (courier) the customer chose.
     *
     * Validated against the KNOWN ids, so an unknown courier is rejected
     * with a 400 before the order is created. The partner never affects
     * the price — it records WHO carries the parcel.
     *
     * Optional: admin-entered orders have no partner radio, and those
     * fall back to the recommended partner.
     */
    deliveryPartnerId: z.enum(DELIVERY_PARTNER_IDS as [string, ...string[]]).optional(),
    /**
     * The id of the chosen advance option.
     *
     * ONLY AN ID — there is deliberately no percentage or amount field
     * for the client to fill in, so a tampered request cannot change
     * what the customer is charged. The percentage is read from the
     * `AdvanceOption` document.
     *
     * Optional: admin-entered orders and old cached checkout bundles
     * send no id, and the server falls back to the admin's default
     * option (or the legacy Settings rule when none is configured).
     */
    advanceOptionId: objectId.optional(),
    paymentMethod: objectId.optional(),
    couponCode: z
      .string()
      .trim()
      .toUpperCase()
      .max(40)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    notes: z.string().trim().max(1000).optional(),
    /* Payment evidence supplied by the customer at checkout (bKash /
     * Nagad sender number + TrxID). Optional because the storefront
     * collects them but COD orders never have them.
     *
     * `senderMobile` is optional because a BANK TRANSFER has no sender
     * mobile — the money moves from a bank account and the customer gives
     * the bank's reference number alone, which rides in `transactionId`.
     * The backend only flips the order to `pending_verification` on the
     * strength of that value, so a bank order verifies exactly as well
     * without a mobile. */
    paymentDetails: z
      .object({
        senderMobile: z
          .string()
          .trim()
          .regex(BD_MOBILE_REGEX, 'Enter a valid Bangladeshi mobile (e.g. 01712345678)')
          .optional(),
        transactionId: z.string().trim().min(6).max(120),
      })
      .strict()
      .optional(),
    /* Optional in-body idempotency key. The `Idempotency-Key` HEADER is
     * the preferred channel (the controller merges it in), but accepting
     * it in the body too lets clients that cannot set headers still get
     * retry-safety. */
    idempotencyKey: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    /* An order must contain something to buy — a product line or a
     * bundle. See `atLeastOneLine` above for why this is not simply
     * `items.min(1)`. */
    atLeastOneLine(val, ctx);

    /* An order must identify WHO it belongs to — either a registered
     * customer account, or a guest's own details. Never neither. */
    if (!val.customer && !val.guestInfo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Either a customer account or guest details are required to place an order',
        path: [],
      });
    }
    /* Supplying both is ambiguous: the guest snapshot would silently
     * disagree with the referenced account. Reject it outright rather
     * than silently picking one. */
    if (val.customer && val.guestInfo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Provide either a customer account or guest details, not both',
        path: [],
      });
    }
  });

/* ----- Admin edit of order details ----- */

/**
 * The admin's edit of an order's details.
 *
 * `advancePaymentPercentOverride` deviates from the store-wide advance
 * rule for THIS order only. `0` explicitly waives the advance; `null`
 * clears the override and hands the order back to the global rule.
 */
export const updateOrderDetailsSchema = z
  .object({
    shippingAddress: shippingAddressInput.optional(),
    notes: z.string().trim().max(1000).optional(),
    paymentMethod: objectId
      .optional()
      .nullable()
      .or(z.literal('').transform(() => null)),
    advancePaymentPercentOverride: z.coerce
      .number()
      .min(0)
      .max(100)
      .optional()
      .nullable()
      .or(z.literal('').transform(() => null)),
  })
  .strict();

/* ----- Status updates ----- */
export const updateOrderStatusSchema = z
  .object({
    orderStatus: z.enum([
      'pending',
      'confirmed',
      'processing',
      'shipped',
      'delivered',
      'cancelled',
      'returned',
    ]),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const updateOrderPaymentStatusSchema = z
  .object({
    paymentStatus: paymentStatusEnum,
    referenceId: z.string().trim().max(120).optional(),
  })
  .strict();

export const cancelOrderSchema = z
  .object({ reason: z.string().trim().max(500).optional() })
  .strict();

/* ----- Manual review (admin only) -----
 * At least one of image or comment is required. Zod's superRefine runs
 * after object validation so we can return a friendly top-level error.
 */
export const orderReviewBodySchema = z
  .object({
    image: z
      .object({
        url: z.string().url('Image URL is invalid'),
        fileId: z.string().trim().min(1, 'Image fileId is required'),
      })
      .optional(),
    comment: z.string().trim().min(1).max(2000).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.image && !val.comment) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one of image or comment is required',
        path: [],
      });
    }
  });

/* ----- Manual payment (admin only) ----- */
export const orderPaymentBodySchema = z
  .object({
    amount: z
      .number()
      .int('Amount must be a whole number')
      .positive('Amount must be greater than zero'),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

/* ----- Invoice params (admin / public) ----- */
export const invoiceParamsSchema = z
  .object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid order id') })
  .strict();

export const invoicePublicParamsSchema = z
  .object({
    orderNumber: z
      .string()
      .trim()
      .min(3, 'Order number is required')
      .max(64, 'Order number is too long')
      .regex(/^[A-Z0-9-]+$/i, 'Order number must contain only letters, numbers and dashes'),
  })
  .strict();

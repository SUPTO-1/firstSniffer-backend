import { ApiError } from '../../utils/ApiError';
import { Coupon } from './coupon.model';
import { pickWritable } from '../_shared/pickWritable';
import { executePagedQuery, type PagedResult } from '../../utils/queryBuilder';
import {
  COUPON_QUERY_CONFIG,
  type CouponDoc,
  type CouponEvaluation,
  type CouponValidation,
  type ICoupon,
  type PublicCoupon,
} from './coupon.interface';

const WRITABLE_COUPON_KEYS = [
  'code',
  'type',
  'value',
  'minPurchase',
  'maxDiscount',
  'expiresAt',
  'usageLimit',
  'perUserLimit',
  'isActive',
] as const;

export function toPublicCoupon(doc: CouponDoc | null): PublicCoupon {
  if (!doc) throw ApiError.notFound('Coupon not found');
  const raw = doc as unknown as Record<string, unknown> & {
    _id?: unknown;
    createdAt?: Date;
    updatedAt?: Date;
  };
  return {
    id: raw._id ? String(raw._id) : '',
    code: ((raw.code as string) ?? '').toUpperCase(),
    type: raw.type as PublicCoupon['type'],
    value: (raw.value as number) ?? 0,
    minPurchase: (raw.minPurchase as number) ?? 0,
    maxDiscount: (raw.maxDiscount as number | null) ?? null,
    expiresAt: raw.expiresAt
      ? new Date(raw.expiresAt as Date | string).toISOString()
      : null,
    usageLimit: (raw.usageLimit as number) ?? 1,
    usedCount: (raw.usedCount as number) ?? 0,
    perUserLimit: (raw.perUserLimit as number | null) ?? null,
    isActive: raw.isActive !== false,
    createdAt: raw.createdAt?.toISOString?.(),
    updatedAt: raw.updatedAt?.toISOString?.(),
  };
}

/**
 * Bangladesh is UTC+6 all year (no daylight saving).
 *
 * The admin's expiry field is a plain DATE, so `z.coerce.date()` turns
 * `'2026-12-31'` into `2026-12-31T00:00:00Z` — which is 06:00 in
 * Bangladesh. A coupon advertised as "valid until 31 December" would
 * therefore have died at 6am on the 31st, eighteen hours early.
 *
 * A date-only value is therefore stored as the END of that day in
 * Bangladesh time.
 */
const BD_UTC_OFFSET_MINUTES = 6 * 60;

/**
 * Normalise an expiry to the moment the coupon actually dies.
 *
 * A value that is exactly midnight UTC is treated as a DATE the admin
 * typed (the `<input type="date">` shape) and is moved to 23:59:59.999
 * Bangladesh time of the same calendar day. A value with a time
 * component is left alone — it was set deliberately.
 */
export function normaliseCouponExpiry(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const isMidnightUtc =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  if (!isMidnightUtc) return date;

  // End of that calendar day in Bangladesh = (day start + 24h) - 6h.
  const endOfBdDay = new Date(
    date.getTime() + 24 * 60 * 60 * 1000 - BD_UTC_OFFSET_MINUTES * 60 * 1000
  );
  return new Date(endOfBdDay.getTime() - 1);
}

export async function createCoupon(input: Partial<ICoupon>): Promise<PublicCoupon> {
  const doc = await Coupon.create({
    ...input,
    code: (input.code ?? '').toUpperCase(),
    expiresAt: normaliseCouponExpiry(input.expiresAt ?? null),
  });
  return toPublicCoupon(doc);
}

export function listCoupons(
  queryStr: Record<string, unknown>
): Promise<PagedResult<ICoupon>> {
  return executePagedQuery<ICoupon>(
    Coupon as unknown as import('mongoose').Model<ICoupon>,
    queryStr,
    COUPON_QUERY_CONFIG
  );
}

export async function getCouponById(id: string): Promise<PublicCoupon> {
  const doc = await Coupon.findById(id);
  return toPublicCoupon(doc);
}

export async function updateCoupon(
  id: string,
  input: Partial<ICoupon>
): Promise<PublicCoupon> {
  const set = pickWritable(
    { ...input, code: (input.code ?? '').toUpperCase() || input.code } as Record<string, unknown>,
    WRITABLE_COUPON_KEYS
  );
  // Re-normalise the expiry on every write — an admin editing a coupon
  // from the date field would otherwise reintroduce the UTC-midnight bug.
  if ('expiresAt' in input) {
    set.expiresAt = normaliseCouponExpiry(input.expiresAt ?? null);
  }
  const doc = await Coupon.findOneAndUpdate(
    { _id: id },
    { $set: set },
    { new: true, runValidators: true, context: 'query' }
  );
  if (!doc) throw ApiError.notFound('Coupon not found');
  return toPublicCoupon(doc);
}

export async function deleteCoupon(id: string): Promise<PublicCoupon> {
  const doc = await Coupon.findOneAndDelete({ _id: id });
  if (!doc) throw ApiError.notFound('Coupon not found');
  return toPublicCoupon(doc);
}

export async function toggleCouponActive(
  id: string,
  isActive: boolean
): Promise<PublicCoupon> {
  const doc = await Coupon.findOneAndUpdate(
    { _id: id },
    { $set: { isActive } },
    { new: true, runValidators: true, context: 'query' }
  );
  if (!doc) throw ApiError.notFound('Coupon not found');
  return toPublicCoupon(doc);
}

/**
 * THE coupon evaluation.
 *
 * This function replaces THREE hand-duplicated copies of the same logic
 * that used to live in `coupon.service.ts` (`validateCoupon`),
 * `order.service.ts` (`previewCoupon`) and a third partial copy inside
 * `createOrder`. Two of them were byte-identical and the third was not
 * — and that divergence is exactly why an invalid coupon code used to
 * create a FULL-PRICE order instead of failing: the order-creation copy
 * simply skipped the reservation when the coupon was not applicable,
 * instead of rejecting it.
 *
 * ONE implementation now, imported by every caller. The preview endpoint
 * and order creation cannot disagree, because they run the same code.
 *
 * NOTHING here writes to the database. Reservation (incrementing
 * `usedCount` and recording the redemption) happens separately and
 * atomically at order-creation time, so a preview never burns a use.
 *
 * THE CHECKS, in order:
 *   1. the code exists
 *   2. the coupon is active
 *   3. it has not expired
 *   4. the TOTAL usage limit is not exhausted
 *   5. the cart meets the minimum purchase
 *   6. the CUSTOMER has not already used it more than `perUserLimit`
 *   7. the discount is computed and capped
 */
export async function evaluateCoupon(
  code: string,
  subtotal: number,
  opts?: { userId?: string | null; guestPhone?: string | null }
): Promise<CouponEvaluation> {
  const normalised = (code ?? '').trim().toUpperCase();
  if (!normalised) {
    return { applied: false, discount: 0, reason: 'Coupon not found' };
  }

  const coupon = await Coupon.findOne({ code: normalised })
    .select(
      'isActive expiresAt usageLimit usedCount type value minPurchase maxDiscount perUserLimit redemptions'
    )
    .lean()
    .exec();

  if (!coupon) {
    return { applied: false, discount: 0, reason: 'Coupon not found', code: normalised };
  }
  if (!coupon.isActive) {
    return { applied: false, discount: 0, reason: 'Coupon is inactive', code: normalised };
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now()) {
    return { applied: false, discount: 0, reason: 'Coupon has expired', code: normalised };
  }
  if (coupon.usedCount >= coupon.usageLimit) {
    return { applied: false, discount: 0, reason: 'Coupon limit reached', code: normalised };
  }
  if (subtotal < coupon.minPurchase) {
    return {
      applied: false,
      discount: 0,
      reason: `Minimum purchase ৳${coupon.minPurchase}`,
      code: normalised,
    };
  }

  /* ----- The per-customer limit ----- */
  const perUserLimit = coupon.perUserLimit ?? null;
  if (perUserLimit !== null) {
    const redemptions = coupon.redemptions ?? [];
    const usedByThisCustomer = redemptions.filter((r) => {
      if (opts?.userId) {
        return String((r as { user?: unknown }).user ?? '') === String(opts.userId);
      }
      if (opts?.guestPhone) {
        return String((r as { guestPhone?: string | null }).guestPhone ?? '') === opts.guestPhone;
      }
      /**
       * No identity is known (an anonymous preview). We cannot prove the
       * customer is over their limit, so we let it through — the check is
       * enforced for real at order creation, where the identity IS known.
       */
      return false;
    }).length;

    if (usedByThisCustomer >= perUserLimit) {
      return {
        applied: false,
        discount: 0,
        reason: 'You have already used this coupon',
        code: normalised,
      };
    }
  }

  /* ----- The discount ----- */
  let discount =
    coupon.type === 'fixed'
      ? coupon.value
      : (Math.min(coupon.value, 100) / 100) * subtotal;

  /**
   * The cap applies to BOTH types.
   *
   * It used to be gated on `type === 'percentage'`, so a fixed coupon
   * with a cap silently ignored it. And the guard was a TRUTHINESS check
   * (`coupon.maxDiscount &&`), so a cap of `0` read as "no cap".
   *
   * The explicit `null` / `undefined` checks below tell those two apart:
   * `null` means no cap, `0` means a zero discount.
   */
  const cap = coupon.maxDiscount;
  const hasCap = cap !== null && cap !== undefined;
  if (hasCap && discount > (cap as number)) {
    discount = cap as number;
  }

  /**
   * Round to the nearest taka.
   *
   * `Math.floor` always rounded DOWN, silently shortchanging the
   * customer by up to ৳1 on every fractional percentage — 12.5% of ৳999
   * is 124.875, and the store kept the odd taka.
   */
  discount = Math.min(Math.round(discount), subtotal);

  return {
    applied: true,
    discount,
    code: coupon.code,
    couponId: String(coupon._id),
  };
}

/**
 * Non-mutating preview used by `/coupons/validate` and the public
 * validate endpoint. Returns the discount the coupon WOULD apply.
 *
 * A thin wrapper over `evaluateCoupon` — kept for the existing callers
 * and the public response shape.
 */
export async function validateCoupon(
  code: string,
  subtotal: number,
  opts?: { userId?: string | null; guestPhone?: string | null }
): Promise<CouponValidation> {
  const evaluation = await evaluateCoupon(code, subtotal, opts);
  if (!evaluation.applied) {
    return {
      valid: false,
      reason: evaluation.reason,
      code: evaluation.code,
    };
  }
  return {
    valid: true,
    discount: evaluation.discount,
    code: evaluation.code,
  };
}

/**
 * RESERVE a coupon for a real order.
 *
 * Two things happen atomically here:
 *   1. `usedCount` is incremented, guarded by the real `usageLimit`.
 *   2. The redemption is recorded against the customer, so the
 *      per-customer limit is enforced across orders.
 *
 * THE GUARD IS THE POINT. Two customers racing for the last slot of a
 * `usageLimit: 1` coupon both pass the initial lookup, but only one
 * matches `{ usedCount: { $lt: usageLimit } }` — the loser gets `null`
 * and the order is rejected. That is why the increment uses a
 * conditional `findOneAndUpdate` and not a read-then-write.
 *
 * Returns the coupon's id on success, or throws if the coupon is gone.
 */
export async function reserveCoupon(
  couponId: string,
  opts?: { userId?: string | null; guestPhone?: string | null }
): Promise<string> {
  const lookup = await Coupon.findById(couponId)
    .select('usageLimit perUserLimit redemptions')
    .lean()
    .exec();
  if (!lookup) throw ApiError.badRequest('Coupon not available');

  /**
   * Re-check the per-customer limit against the CURRENT redemption list.
   *
   * `evaluateCoupon` already checked it, but that was a read taken before
   * the order was priced. Between then and now the customer may have
   * placed another order with the same code, so it is checked again
   * here — inside the same operation that records the redemption.
   */
  const perUserLimit = lookup.perUserLimit ?? null;
  if (perUserLimit !== null) {
    const usedByThisCustomer = (lookup.redemptions ?? []).filter((r) => {
      if (opts?.userId) {
        return String((r as { user?: unknown }).user ?? '') === String(opts.userId);
      }
      if (opts?.guestPhone) {
        return String((r as { guestPhone?: string | null }).guestPhone ?? '') === opts.guestPhone;
      }
      return false;
    }).length;

    if (usedByThisCustomer >= perUserLimit) {
      throw ApiError.badRequest('You have already used this coupon');
    }
  }

  const updated = await Coupon.findOneAndUpdate(
    { _id: couponId, usedCount: { $lt: lookup.usageLimit } },
    {
      $inc: { usedCount: 1 },
      $push: {
        redemptions: {
          ...(opts?.userId ? { user: opts.userId } : {}),
          ...(opts?.guestPhone ? { guestPhone: opts.guestPhone } : {}),
          at: new Date(),
        },
      },
    },
    { new: true }
  ).lean();

  if (!updated) throw ApiError.badRequest('Coupon limit reached');
  return String(updated._id);
}

/**
 * RELEASE a coupon that was reserved for an order which never
 * completed.
 *
 * When an order is cancelled or returned, the inventory is restored —
 * but the coupon's use was NOT, so a `usageLimit: 1` coupon was burned
 * permanently by a dead order and the next customer was told "Coupon
 * limit reached" even though nobody had ever received a discount.
 *
 * Both the counter and the redemption record are released together.
 * The `$gte: 1` guard on the counter means we never decrement below
 * zero if the release is somehow attempted twice.
 */
export async function releaseCoupon(couponId: string): Promise<boolean> {
  const coupon = await Coupon.findById(couponId)
    .select('redemptions')
    .lean()
    .exec();
  if (!coupon) return false;

  const redemptions = coupon.redemptions ?? [];
  if (redemptions.length === 0) {
    // Nothing recorded — but the counter may still have been incremented
    // by an order created before redemptions existed. Release it anyway.
    const result = await Coupon.updateOne(
      { _id: couponId, usedCount: { $gte: 1 } },
      { $inc: { usedCount: -1 } }
    );
    return (result.modifiedCount ?? 0) > 0;
  }

  // Remove the most recent redemption and give the use back.
  const result = await Coupon.updateOne(
    { _id: couponId, usedCount: { $gte: 1 } },
    {
      $inc: { usedCount: -1 },
      $pop: { redemptions: 1 },
    }
  );
  return (result.modifiedCount ?? 0) > 0;
}
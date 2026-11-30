import type { Document } from 'mongoose';
import type { QueryConfig } from '../../utils/queryBuilder';

export type CouponType = 'fixed' | 'percentage';

export interface ICoupon {
  code: string;
  type: CouponType;
  /** For `fixed`: ৳ amount. For `percentage`: percent (0-100). */
  value: number;
  minPurchase: number;
  /**
   * The maximum discount this coupon can ever give, in ৳.
   *
   * Applies to BOTH types. It used to be gated on `type === 'percentage'`,
   * which silently ignored it for fixed coupons — an admin who set a cap
   * on a fixed coupon got no cap and no warning.
   *
   * `null` means "no cap". Note that `0` is a REAL cap (a zero discount),
   * not "no cap" — the old truthiness check could not tell them apart.
   */
  maxDiscount?: number | null;
  expiresAt?: Date | null;
  usageLimit: number;
  usedCount: number;
  /**
   * How many times ONE customer may redeem this coupon.
   *
   * `null` means unlimited per customer. Without this a one-shot promo
   * could be redeemed repeatedly by the same person, because only the
   * TOTAL limit was enforced.
   */
  perUserLimit?: number | null;
  /**
   * Who redeemed this coupon and when.
   *
   * Guests have no user id, so a guest redemption is keyed by their
   * normalised phone number instead (stored in `guestPhone`).
   */
  redemptions: ICouponRedemption[];
  isActive: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * One redemption record.
 *
 * `user` is set for a signed-in customer; `guestPhone` for a guest
 * checkout. At least one of the two is always present.
 */
export interface ICouponRedemption {
  user?: unknown;
  at: Date;
  guestPhone?: string | null;
}

export type CouponDoc = ICoupon & Document & { _id: unknown };

export interface PublicCoupon {
  id: string;
  code: string;
  type: CouponType;
  value: number;
  minPurchase: number;
  maxDiscount?: number | null;
  expiresAt?: string | null;
  usageLimit: number;
  usedCount: number;
  perUserLimit?: number | null;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface CouponValidation {
  valid: boolean;
  reason?: string;
  discount?: number;
  code?: string;
}

/**
 * The result of evaluating a coupon against a cart.
 *
 * This is the SINGLE shape every caller works with — the admin/admin-preview
 * endpoint, the public preview endpoint, and order creation all read the
 * same fields, so they cannot drift apart.
 */
export interface CouponEvaluation {
  /** Did every check pass? */
  applied: boolean;
  /** The ৳ discount this coupon grants. `0` when `applied` is false. */
  discount: number;
  /** Why it was refused. Present only when `applied` is false. */
  reason?: string;
  /** The canonical (uppercased) code. */
  code?: string;
  /** The coupon's id, so the caller can reserve/release the redemption. */
  couponId?: string;
}

export const COUPON_QUERY_CONFIG: QueryConfig = {
  searchFields: ['code'],
  allowedFilters: {
    isActive: 'boolean',
    type: 'enum:fixed,percentage',
  },
  defaultSort: '-createdAt',
  maxLimit: 100,
};
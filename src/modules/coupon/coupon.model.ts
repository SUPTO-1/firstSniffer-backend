import mongoose, { Schema, type Model } from 'mongoose';
import type { ICoupon, CouponDoc } from './coupon.interface';

const ObjectId = mongoose.Schema.Types.ObjectId;

/**
 * One redemption of this coupon.
 *
 * `user` is set for a signed-in customer; `guestPhone` for a guest
 * checkout. At least one is always present — the per-user limit is
 * checked against whichever identity is known.
 */
const CouponRedemptionSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User' },
    at: { type: Date, default: Date.now },
    /** Normalised phone, used to key guest redemptions. */
    guestPhone: { type: String, trim: true, default: null },
  },
  { _id: false }
);

const CouponSchema = new Schema<CouponDoc>(
  {
    code: {
      type: String,
      required: true,
      unique: true,
      sparse: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    type: {
      type: String,
      enum: ['fixed', 'percentage'],
      required: true,
    },
    value: { type: Number, required: true, min: 0 },
    minPurchase: { type: Number, default: 0, min: 0 },
    /**
     * The maximum discount this coupon can ever give.
     *
     * `null` = no cap. `0` is a real cap (a zero discount) — the code
     * checks `!= null` rather than truthiness so the two are distinct.
     */
    maxDiscount: { type: Number, default: null, min: 0 },
    expiresAt: { type: Date, default: null },
    usageLimit: { type: Number, required: true, min: 1 },
    usedCount: { type: Number, default: 0, min: 0 },
    /**
     * How many times ONE customer may redeem this coupon.
     *
     * `null` = unlimited per customer. Only the TOTAL limit existed
     * before, so a one-shot promo could be redeemed repeatedly by the
     * same person.
     */
    perUserLimit: { type: Number, default: null, min: 1 },
    redemptions: { type: [CouponRedemptionSchema], default: [] },
    isActive: { type: Boolean, default: true, index: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = (ret._id as { toString(): string } | undefined)?.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = (ret._id as { toString(): string } | undefined)?.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

export const Coupon: Model<CouponDoc> =
  (mongoose.models.Coupon as Model<CouponDoc>) ||
  mongoose.model<CouponDoc>('Coupon', CouponSchema);
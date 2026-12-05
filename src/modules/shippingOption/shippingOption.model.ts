import mongoose, { Schema, type Model } from 'mongoose';
import type { IShippingOption, ShippingOptionDoc } from './shippingOption.interface';

const ShippingOptionSchema = new Schema<ShippingOptionDoc>(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      minlength: [2, 'Name must be at least 2 characters'],
      maxlength: [80, 'Name is too long'],
    },
    /**
     * The delivery charge in taka. `min: 0` allows a genuinely free
     * option (free pickup, a promotional free-shipping option).
     */
    price: {
      type: Number,
      required: [true, 'Price is required'],
      min: [0, 'Price cannot be negative'],
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: [200, 'Description is too long'],
    },
    isActive: { type: Boolean, default: true },
    displayOrder: { type: Number, default: 0, min: 0 },
    /**
     * TRUE ONLY on the internal "the defaults have been seeded" marker
     * document. A real option never has this set.
     *
     * WHY A MARKER DOCUMENT
     *
     * The seed must run exactly once — otherwise an admin who deletes
     * every delivery option would silently get the two defaults back.
     * But the "has it been seeded" fact has to live in the DATABASE,
     * not in a module variable, because the database can be emptied
     * underneath us (a fresh install, a restore from a dump, a test
     * truncation) and the defaults must be seeded again in that case.
     *
     * A hidden marker row satisfies both: it survives an admin deleting
     * the visible options, and it disappears with the rest of the
     * collection when the database itself is reset.
     *
     * Every query that lists or resolves options filters it out with
     * `isSeedMarker: { $ne: true }` — see `shippingOption.service.ts`.
     */
    isSeedMarker: { type: Boolean, default: false },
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

/**
 * The order number and name together must be unique — two options with
 * the same label would be indistinguishable to a customer and to the
 * admin picking one at a glance.
 */
ShippingOptionSchema.index({ name: 1 }, { unique: true });

export const ShippingOption: Model<ShippingOptionDoc> =
  (mongoose.models.ShippingOption as Model<ShippingOptionDoc>) ||
  mongoose.model<ShippingOptionDoc>('ShippingOption', ShippingOptionSchema);

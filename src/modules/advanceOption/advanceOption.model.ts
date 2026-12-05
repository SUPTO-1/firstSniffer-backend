import mongoose, { Schema, type Model } from 'mongoose';
import type { IAdvanceOption, AdvanceOptionDoc } from './advanceOption.interface';

const AdvanceOptionSchema = new Schema<AdvanceOptionDoc>(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      minlength: [2, 'Name must be at least 2 characters'],
      maxlength: [80, 'Name is too long'],
    },
    /**
     * The percentage of the total to be paid up front.
     *
     * `0` IS VALID: it means "pay the whole amount up front". The
     * snapshot's `payFullAmount` flag is what tells that apart from "no
     * advance at all" — the two mean opposite things, and confusing them
     * would quote ৳0 up front for an option labelled "Pay Full Amount".
     */
    percent: {
      type: Number,
      required: [true, 'Percentage is required'],
      min: [0, 'Percentage cannot be negative'],
      max: [100, 'Percentage cannot be more than 100'],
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
     * TRUE ONLY on the internal "the default has been seeded" marker
     * document. A real option never has this set.
     *
     * WHY A MARKER DOCUMENT
     *
     * The seed must run exactly once — otherwise an admin who deletes
     * every advance option would silently get the default back. But the
     * "has it been seeded" fact has to live in the DATABASE, not in a
     * module variable, because the database can be emptied underneath us
     * (a fresh install, a restore from a dump, a test truncation) and
     * the default must be seeded again in that case.
     *
     * A hidden marker row satisfies both: it survives an admin deleting
     * the visible options, and it disappears with the rest of the
     * collection when the database itself is reset.
     *
     * Every query that lists or resolves options filters it out with
     * `isSeedMarker: { $ne: true }` — see `advanceOption.service.ts`.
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
 * The name must be unique — two options with the same label would be
 * indistinguishable to a customer and to the admin picking one at a
 * glance.
 *
 * The uniqueness is enforced at the service layer too (case-insensitively,
 * skipping the marker), because a Mongo index is case-SENSITIVE and would
 * happily accept "30% Advance" next to "30% advance".
 */
AdvanceOptionSchema.index({ name: 1 }, { unique: true });

export const AdvanceOption: Model<AdvanceOptionDoc> =
  (mongoose.models.AdvanceOption as Model<AdvanceOptionDoc>) ||
  mongoose.model<AdvanceOptionDoc>('AdvanceOption', AdvanceOptionSchema);

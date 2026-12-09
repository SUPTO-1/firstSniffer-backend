import mongoose, { Schema, type Model } from 'mongoose';
import type { AnnouncementDoc } from './announcement.interface';

const AnnouncementSchema = new Schema<AnnouncementDoc>(
  {
    /**
     * The announcement's text — the WHOLE of it.
     *
     * The bar shows one line, so there is no body and no link. The
     * title is therefore REQUIRED: an announcement with no text would
     * render as an empty strip, which is worse than no bar at all.
     */
    title: {
      type: String,
      required: [true, 'Title is required'],
      trim: true,
      minlength: [2, 'Title must be at least 2 characters'],
      maxlength: [160, 'Title is too long'],
    },
    isActive: { type: Boolean, default: true },
    displayOrder: { type: Number, default: 0, min: 0 },
    speed: {
      type: String,
      enum: ['slow', 'medium'],
      default: 'slow',
    },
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
 * The order the announcements are read in.
 *
 * The storefront sorts by `displayOrder` and then by creation time, so
 * an admin who leaves the order at zero still gets a stable, sensible
 * sequence.
 */
AnnouncementSchema.index({ displayOrder: 1, createdAt: 1 });

export const Announcement: Model<AnnouncementDoc> =
  (mongoose.models.Announcement as Model<AnnouncementDoc>) ||
  mongoose.model<AnnouncementDoc>('Announcement', AnnouncementSchema);

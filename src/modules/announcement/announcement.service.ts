import { Announcement } from './announcement.model';
import { ApiError } from '../../utils/ApiError';
import type {
  AdminAnnouncement,
  IAnnouncement,
  PublicAnnouncement,
} from './announcement.interface';

/**
 * Maps a stored document to the public shape.
 */
export function toPublicAnnouncement(
  doc: IAnnouncement & { _id?: unknown }
): PublicAnnouncement {
  return {
    id: String(doc._id),
    title: doc.title ?? '',
    displayOrder: doc.displayOrder ?? 0,
    speed: doc.speed ?? 'slow',
  };
}

/**
 * Maps a stored document to the ADMIN shape — the public one plus the
 * active flag, which the storefront must never see.
 */
export function toAdminAnnouncement(
  doc: IAnnouncement & { _id?: unknown }
): AdminAnnouncement {
  return {
    ...toPublicAnnouncement(doc),
    isActive: doc.isActive ?? true,
  };
}

/**
 * Every announcement, active or not. Admin-only use — the storefront
 * must never see an inactive announcement.
 */
export async function listAnnouncements(): Promise<AdminAnnouncement[]> {
  const docs = await Announcement.find().sort({
    displayOrder: 1,
    createdAt: 1,
  });
  return docs.map((d) => toAdminAnnouncement(d));
}

/**
 * Only the ACTIVE announcements — the list the storefront shows.
 */
export async function listActiveAnnouncements(): Promise<
  PublicAnnouncement[]
> {
  const docs = await Announcement.find({ isActive: true })
    .sort({ displayOrder: 1, createdAt: 1 })
    .lean();

  return docs.map((doc) => toPublicAnnouncement(doc));
}

export interface AnnouncementInput {
  title?: string;
  isActive?: boolean;
  displayOrder?: number;
  speed?: 'slow' | 'medium';
}

export async function createAnnouncement(
  input: AnnouncementInput
): Promise<AdminAnnouncement> {
  const doc = await Announcement.create({
    title: input.title?.trim() ?? '',
    isActive: input.isActive ?? true,
    displayOrder: input.displayOrder ?? 0,
    speed: input.speed ?? 'slow',
  });
  return toAdminAnnouncement(doc);
}

export async function updateAnnouncement(
  id: string,
  input: Partial<AnnouncementInput>
): Promise<AdminAnnouncement> {
  const doc = await Announcement.findOne({ _id: id });
  if (!doc) throw ApiError.notFound('Announcement not found');

  if (input.title !== undefined) doc.title = input.title.trim();
  if (input.isActive !== undefined) doc.isActive = input.isActive;
  if (input.displayOrder !== undefined) doc.displayOrder = input.displayOrder;
  if (input.speed !== undefined) doc.speed = input.speed;

  await doc.save();
  return toAdminAnnouncement(doc);
}

export async function deleteAnnouncement(id: string): Promise<void> {
  const doc = await Announcement.findOneAndDelete({ _id: id });
  if (!doc) throw ApiError.notFound('Announcement not found');
}

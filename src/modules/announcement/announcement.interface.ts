import type { Document } from 'mongoose';

/**
 * A site-wide announcement the admin can publish.
 *
 * WHY A COLLECTION AND NOT SETTINGS FIELDS
 *
 * The store used to have exactly ONE announcement, stored as five flat
 * fields on the Settings singleton (`announcementEnabled`,
 * `announcementTitle`, …). That can express one announcement only.
 *
 * The admin now needs SEVERAL live at once — a delivery notice AND a
 * seasonal offer AND a new-arrival note — so a fixed set of scalars
 * cannot express it. Each announcement is its own document, and the
 * storefront renders the ACTIVE ones as a bar.
 */
export interface IAnnouncement {
  _id: unknown;

  /**
   * The announcement's text — the WHOLE of it.
   *
   * It is a title and nothing else. The bar shows one line of text, so
   * there is no body, no description and no link to carry. An
   * announcement that needs a paragraph is a page, not a bar.
   */
  title: string;

  /**
   * Whether the announcement appears on the storefront.
   *
   * An INACTIVE announcement is hidden from the storefront entirely but
   * stays in the admin table — the admin can draft a message ahead of
   * time and switch it on when it is ready.
   */
  isActive: boolean;

  /**
   * The order in which the announcements are listed. Lower first.
   */
  displayOrder: number;

  /**
   * How fast the bar scrolls when more than one announcement is live.
   *
   * `slow` is the calm default; `medium` moves a little quicker. A
   * SINGLE announcement never moves at all, whatever this says — there
   * is nothing to scroll to.
   */
  speed: 'slow' | 'medium';

  createdAt?: Date;
  updatedAt?: Date;
}

export type AnnouncementDoc = IAnnouncement & Document & { _id: unknown };

/**
 * The public shape the storefront sees.
 *
 * It carries no admin-only field, so it is safe to return from the
 * public endpoint.
 */
export interface PublicAnnouncement {
  id: string;
  title: string;
  displayOrder: number;
  speed: 'slow' | 'medium';
}

/**
 * The ADMIN shape — the public one plus the active flag.
 *
 * The admin table needs `isActive` to render the status badge and to
 * offer an activate/deactivate toggle. The public endpoint returns
 * active announcements only, so this shape is admin-only.
 */
export interface AdminAnnouncement extends PublicAnnouncement {
  isActive: boolean;
}

import { Settings } from './settings.model';
import { ApiError } from '../../utils/ApiError';
import { deleteImageKitFile } from '../imagekit/imagekit.service';
import { pickWritable } from '../_shared/pickWritable';
import type { PublicSettings, IMediaRef } from './settings.interface';

/* ------------------------------------------------------------------
 *  Whitelist of writable scalar keys (top-level only).
 *  Nested image refs are picked explicitly below.
 * ------------------------------------------------------------------ */
const WRITABLE_SETTINGS_KEYS = [
  'storeName',
  'contactEmail',
  'contactPhone',
  'contactAddress',
  'socialFacebook',
  'socialInstagram',
  'socialTiktok',
  'socialYoutube',
  'insideCtgCharge',
  'outsideCtgCharge',
  'freeShippingThreshold',
  'defaultSafetyBufferMl',
  'lowStockDefaultMl',
  'orderNumberPrefix',
  'invoicePrefix',
  'advancePaymentRequired',
  'advancePaymentPercent',
  'featuredCount',
  'newArrivalCount',
  'bestSellerCount',
  'topRatedCount',
  'comboCount',
  'discountEnabled',
  'discountCtaHref',
  'discountEyebrow',
  'discountHeadline',
  'discountSubheadline',
  'discountCtaLabel',
  'heroEyebrow',
  'heroHeadline',
  'heroSubheadline',
  'heroCtaLabel',
  'heroCtaHref',
  'heroPriceLabel',
  'heroPriceValue',
  'footerBlurb',
  'announcementEnabled',
  'announcementTitle',
  'announcementBody',
  'announcementLinkLabel',
  'announcementLink',
] as const;

/* ------------------------------------------------------------------
 *  Serialisation — flattens nested fields into the public shape so
 *  the storefront doesn't need to know the storage layout.
 * ------------------------------------------------------------------ */
function toMediaRef(value: unknown): IMediaRef {
  const v = (value as Partial<IMediaRef> | undefined) ?? {};
  return {
    url: v.url ?? '',
    fileId: v.fileId ?? '',
  };
}

export function toPublicSettings(doc: unknown): PublicSettings {
  const raw = doc as Record<string, unknown> & {
    updatedBy?: { toString(): string } | string;
    updatedAt?: Date;
  };
  const insideCtgCharge = (raw.insideCtgCharge as number) ?? 60;
  const outsideCtgCharge = (raw.outsideCtgCharge as number) ?? 120;
  const freeShippingThreshold = (raw.freeShippingThreshold as number) ?? 0;
  const defaultSafetyBufferMl = (raw.defaultSafetyBufferMl as number) ?? 0;
  const lowStockDefaultMl = (raw.lowStockDefaultMl as number) ?? 30;
  const orderNumberPrefix = (raw.orderNumberPrefix as string) ?? 'FS';
  const invoicePrefix = (raw.invoicePrefix as string) ?? 'INV';
  /**
   * The store-wide advance rule. The defaults mirror the Mongoose
   * schema, so a settings document written before these fields existed
   * still produces "no advance required" rather than an undefined value
   * the storefront would have to guess at.
   */
  const advancePaymentRequired = (raw.advancePaymentRequired as boolean) ?? false;
  const advancePaymentPercent = (raw.advancePaymentPercent as number) ?? 0;
  const featuredCount = (raw.featuredCount as number) ?? 8;
  const newArrivalCount = (raw.newArrivalCount as number) ?? 8;
  const bestSellerCount = (raw.bestSellerCount as number) ?? 8;
  /* These two defaults mirror the Mongoose schema's defaults, so a
   * settings document written before these fields existed still produces a
   * sensible, non-zero count through the public API instead of an
   * undefined one the storefront would have to guess at. */
  const topRatedCount = (raw.topRatedCount as number) ?? 7;
  const comboCount = (raw.comboCount as number) ?? 4;
  const heroImage = toMediaRef(raw.heroImage);
  const discountImage = toMediaRef(raw.discountImage);
  const discountEnabled = (raw.discountEnabled as boolean) ?? true;
  const discountCtaHref =
    (raw.discountCtaHref as string)?.trim() || '/';

  /* ----- Landing-page copy (CMS-managed). Trimmed with hard fallbacks so a
   * blank string in the DB can never render an empty hero. ----- */
  const heroEyebrow =
    (raw.heroEyebrow as string)?.trim() || 'Authentic Luxury Decants';
  const heroHeadline =
    (raw.heroHeadline as string)?.trim() || 'The Art of Scent.';
  const heroSubheadline =
    (raw.heroSubheadline as string)?.trim() ||
    'Discover fragrances worth remembering.';
  const heroCtaLabel =
    (raw.heroCtaLabel as string)?.trim() || 'Explore Collection';
  const heroCtaHref = (raw.heroCtaHref as string)?.trim() || '/';
  const heroPriceLabel =
    (raw.heroPriceLabel as string)?.trim() || 'Decants from';
  const heroPriceValue = (raw.heroPriceValue as string)?.trim() || '৳2,200';

  const discountEyebrow =
    (raw.discountEyebrow as string)?.trim() || 'Limited Time Only';
  const discountHeadline =
    (raw.discountHeadline as string)?.trim() ||
    'Up to 20% Off Selected Decants';
  const discountSubheadline =
    (raw.discountSubheadline as string)?.trim() ||
    'Discover premium fragrances at a rare reduction. Same authenticity. More to explore.';
  const discountCtaLabel =
    (raw.discountCtaLabel as string)?.trim() || 'Shop the Offer';

  const footerBlurb =
    (raw.footerBlurb as string)?.trim() ||
    'Authentic luxury perfume decants. Bangladesh’s favourite destination for genuine, hand-filled fragrances in considered sizes.';

  /**
   * The site-wide announcement.
   *
   * `announcementEnabled` is the master switch. It defaults to FALSE, so
   * a store that never touches the announcement never sees the modal —
   * the announcement is opt-in, not a site default.
   *
   * The copy is NOT given a fallback. A blank title or body with the
   * switch on would render an empty modal, which is worse than no
   * modal — so the storefront treats "enabled but empty" as "nothing to
   * show" and skips it entirely.
   */
  const announcementEnabled = (raw.announcementEnabled as boolean) ?? false;
  const announcementTitle = (raw.announcementTitle as string)?.trim() ?? '';
  const announcementBody = (raw.announcementBody as string)?.trim() ?? '';
  const announcementLinkLabel =
    (raw.announcementLinkLabel as string)?.trim() ?? '';
  const announcementLink = (raw.announcementLink as string)?.trim() ?? '';

  return {
    id: raw._id ? String(raw._id) : 'global',
    storeName: (raw.storeName as string) ?? 'First Sniffer',
    storeLogo: toMediaRef(raw.storeLogo),
    storeFavicon: toMediaRef(raw.storeFavicon),
    contactEmail: (raw.contactEmail as string) ?? '',
    contactPhone: (raw.contactPhone as string) ?? '',
    contactAddress: (raw.contactAddress as string) ?? '',
    socialFacebook: (raw.socialFacebook as string) ?? '',
    socialInstagram: (raw.socialInstagram as string) ?? '',
    socialTiktok: (raw.socialTiktok as string) ?? '',
    socialYoutube: (raw.socialYoutube as string) ?? '',
    shipping: {
      insideCtgCharge,
      outsideCtgCharge,
      freeShippingThreshold,
    },
    inventoryDefaults: {
      defaultSafetyBufferMl,
      lowStockDefaultMl,
    },
    orders: {
      orderNumberPrefix,
      invoicePrefix,
      advancePaymentRequired,
      advancePaymentPercent,
    },
    homepage: {
      featuredCount,
      newArrivalCount,
      bestSellerCount,
      topRatedCount,
      comboCount,
      heroImage,
      discountImage,
      discountEnabled,
      discountCtaHref,
    },
    hero: {
      image: heroImage,
      eyebrow: heroEyebrow,
      headline: heroHeadline,
      subheadline: heroSubheadline,
      ctaLabel: heroCtaLabel,
      ctaHref: heroCtaHref,
      priceLabel: heroPriceLabel,
      priceValue: heroPriceValue,
    },
    discount: {
      image: discountImage,
      enabled: discountEnabled,
      ctaHref: discountCtaHref,
      eyebrow: discountEyebrow,
      headline: discountHeadline,
      subheadline: discountSubheadline,
      ctaLabel: discountCtaLabel,
    },
    footer: {
      blurb: footerBlurb,
    },
    announcement: {
      enabled: announcementEnabled,
      title: announcementTitle,
      body: announcementBody,
      linkLabel: announcementLinkLabel,
      link: announcementLink,
    },
    /* flat aliases (back-compat) */
    insideCtgCharge,
    outsideCtgCharge,
    freeShippingThreshold,
    defaultSafetyBufferMl,
    lowStockDefaultMl,
    orderNumberPrefix,
    invoicePrefix,
    featuredCount,
    newArrivalCount,
    bestSellerCount,
    topRatedCount,
    comboCount,
    advancePaymentRequired,
    advancePaymentPercent,
    heroImage,
    discountImage,
    discountEnabled,
    discountCtaHref,
    heroEyebrow,
    heroHeadline,
    heroSubheadline,
    heroCtaLabel,
    heroCtaHref,
    heroPriceLabel,
    heroPriceValue,
    discountEyebrow,
    discountHeadline,
    discountSubheadline,
    discountCtaLabel,
    footerBlurb,
    announcementEnabled,
    announcementTitle,
    announcementBody,
    announcementLinkLabel,
    announcementLink,
    updatedBy: raw.updatedBy ? String(raw.updatedBy) : undefined,
    updatedAt: raw.updatedAt?.toISOString?.(),
  };
}

/**
 * Returns the singleton settings doc, creating it with defaults on first
 * call. Always succeeds — never throws on missing row.
 */
export async function getSettings(): Promise<PublicSettings> {
  let doc = await Settings.findById('global');
  if (!doc) {
    doc = await Settings.create({ _id: 'global' });
  }
  return toPublicSettings(doc);
}

/**
 * Enforce the advance-payment invariant at the SERVICE layer.
 *
 * The HTTP route validates this through the Zod schema, but the service
 * is reachable from other places too — a seed script, an admin job, a
 * future internal caller. A single unguarded write path would let the
 * store end up configured as "advance required, 0%", which contradicts
 * itself: the toggle says money is due up front while the percentage
 * says nothing is.
 *
 * Failing loudly at the service boundary means the invalid state can
 * never be persisted, however the write was attempted.
 */
function assertValidAdvanceConfig(input: {
  advancePaymentRequired?: boolean;
  advancePaymentPercent?: number;
}): void {
  if (input.advancePaymentRequired !== true) return;

  const percent = Number(input.advancePaymentPercent ?? 0);
  if (!Number.isFinite(percent) || percent <= 0) {
    throw ApiError.badRequest(
      'Advance payment percentage must be greater than 0'
    );
  }
  if (percent > 100) {
    throw ApiError.badRequest(
      'Advance payment percentage cannot be greater than 100'
    );
  }
}

/**
 * Updates the singleton. Uses `pickWritable` so unknown keys are dropped.
 * For nested image refs (`storeLogo` / `storeFavicon`) we compare the
 * incoming `fileId` to the existing one and fire-and-forget delete the
 * old ImageKit file when it changes.
 */
export async function updateSettings(
  input: Record<string, unknown>,
  actorId?: string
): Promise<PublicSettings> {
  // Ensure the row exists so findOneAndUpdate can target it.
  await getSettings();

  const existing = await Settings.findById('global');
  if (!existing) throw ApiError.notFound('Settings not found');

  const set: Record<string, unknown> = pickWritable(
    input,
    WRITABLE_SETTINGS_KEYS
  );

  /**
   * The advance invariant is checked against the MERGED result, not just
   * the incoming fields.
   *
   * A partial update can create an invalid state in two ways:
   *
   *   - The admin turns the toggle ON but sends no percentage. The
   *     existing percentage (0) applies, so the store would claim an
   *     advance is required while demanding none.
   *   - The admin leaves the toggle ON and sends a percentage of 0.
   *
   * Merging first means both are caught, and a partial update that does
   * not touch the advance fields at all is unaffected.
   */
  assertValidAdvanceConfig({
    advancePaymentRequired:
      (set.advancePaymentRequired as boolean | undefined) ??
      existing.advancePaymentRequired,
    advancePaymentPercent:
      (set.advancePaymentPercent as number | undefined) ??
      existing.advancePaymentPercent,
  });

  /* ----- Nested image refs ----- */
  if (input.storeLogo && typeof input.storeLogo === 'object') {
    const incoming = input.storeLogo as IMediaRef;
    const oldFileId = (existing.storeLogo as IMediaRef | undefined)?.fileId;
    set.storeLogo = {
      url: incoming.url ?? (existing.storeLogo as IMediaRef)?.url ?? '',
      fileId:
        incoming.fileId ?? (existing.storeLogo as IMediaRef)?.fileId ?? '',
    };
    if (oldFileId && incoming.fileId && oldFileId !== incoming.fileId) {
      void deleteImageKitFile(oldFileId);
    }
  }
  if (input.storeFavicon && typeof input.storeFavicon === 'object') {
    const incoming = input.storeFavicon as IMediaRef;
    const oldFileId = (existing.storeFavicon as IMediaRef | undefined)?.fileId;
    set.storeFavicon = {
      url: incoming.url ?? (existing.storeFavicon as IMediaRef)?.url ?? '',
      fileId:
        incoming.fileId ?? (existing.storeFavicon as IMediaRef)?.fileId ?? '',
    };
    if (oldFileId && incoming.fileId && oldFileId !== incoming.fileId) {
      void deleteImageKitFile(oldFileId);
    }
  }

  /* ----- Homepage banner image refs ----- */
  if (input.heroImage && typeof input.heroImage === 'object') {
    const incoming = input.heroImage as IMediaRef;
    const oldFileId = (existing.heroImage as IMediaRef | undefined)?.fileId;
    set.heroImage = {
      url: incoming.url ?? (existing.heroImage as IMediaRef)?.url ?? '',
      fileId:
        incoming.fileId ?? (existing.heroImage as IMediaRef)?.fileId ?? '',
    };
    if (oldFileId && incoming.fileId && oldFileId !== incoming.fileId) {
      void deleteImageKitFile(oldFileId);
    }
  }
  if (input.discountImage && typeof input.discountImage === 'object') {
    const incoming = input.discountImage as IMediaRef;
    const oldFileId = (existing.discountImage as IMediaRef | undefined)?.fileId;
    set.discountImage = {
      url: incoming.url ?? (existing.discountImage as IMediaRef)?.url ?? '',
      fileId:
        incoming.fileId ?? (existing.discountImage as IMediaRef)?.fileId ?? '',
    };
    if (oldFileId && incoming.fileId && oldFileId !== incoming.fileId) {
      void deleteImageKitFile(oldFileId);
    }
  }

  if (actorId) set.updatedBy = actorId;
  if (Object.keys(set).length === 0) {
    return toPublicSettings(existing);
  }

  const doc = await Settings.findOneAndUpdate(
    { _id: 'global' },
    { $set: set },
    { new: true, runValidators: true }
  );
  if (!doc) throw ApiError.notFound('Settings not found');
  return toPublicSettings(doc);
}

import { AdvanceOption } from './advanceOption.model';
import { ApiError } from '../../utils/ApiError';
import { Settings } from '../settings/settings.model';
import type {
  AdminAdvanceOption,
  IAdvanceOption,
  PublicAdvanceOption,
} from './advanceOption.interface';

/**
 * Maps a stored document to the public shape.
 */
export function toPublicAdvanceOption(
  doc: IAdvanceOption & { _id?: unknown }
): PublicAdvanceOption {
  return {
    id: String(doc._id),
    name: doc.name,
    percent: doc.percent ?? 0,
    description: doc.description ?? '',
    displayOrder: doc.displayOrder ?? 0,
  };
}

/**
 * Maps a stored document to the ADMIN shape — the public one plus the
 * active flag, which the storefront must never see.
 */
export function toAdminAdvanceOption(
  doc: IAdvanceOption & { _id?: unknown }
): AdminAdvanceOption {
  return {
    ...toPublicAdvanceOption(doc),
    isActive: doc.isActive ?? true,
  };
}

/**
 * The filter that hides the internal seed marker from every listing.
 *
 * The marker is a real document in the collection — it just is not an
 * advance option. Every query that lists or resolves options excludes
 * it, so it never reaches the admin panel, the storefront, or the
 * payment path.
 */
const NOT_THE_MARKER = { isSeedMarker: { $ne: true } };

/**
 * Every advance option, active or not. Admin-only use — the storefront
 * must never see an inactive option.
 */
export async function listAdvanceOptions(): Promise<AdminAdvanceOption[]> {
  const docs = await AdvanceOption.find(NOT_THE_MARKER).sort({
    displayOrder: 1,
    name: 1,
  });
  return docs.map((d) => toAdminAdvanceOption(d));
}

/**
 * Only the ACTIVE options — the list the storefront shows.
 */
export async function listActiveAdvanceOptions(): Promise<
  PublicAdvanceOption[]
> {
  const docs = await AdvanceOption.find({
    ...NOT_THE_MARKER,
    isActive: true,
  }).sort({
    displayOrder: 1,
    name: 1,
  });
  return docs.map((d) => toPublicAdvanceOption(d));
}

/**
 * Fetches one option by id.
 *
 * `activeOnly` is how the payment path enforces "customers cannot select
 * an inactive option": the id comes from the client, and a deactivated
 * option must be rejected rather than quietly charged at its old rate.
 *
 * NOTE: the admin's order-edit rebuild path resolves with
 * `activeOnly = false`, because a DEACTIVATED option must not 400 the
 * admin's payment-method edit — the order keeps the terms it was
 * created with.
 */
export async function getAdvanceOption(
  id: string,
  activeOnly = false
): Promise<PublicAdvanceOption> {
  const doc = await AdvanceOption.findOne({
    _id: id,
    ...NOT_THE_MARKER,
  });
  if (!doc) throw ApiError.notFound('Advance option not found');
  if (activeOnly && !doc.isActive) {
    throw ApiError.badRequest('This advance option is no longer available');
  }
  return toPublicAdvanceOption(doc);
}

/**
 * The FIRST active option — the store's configured default.
 *
 * This is what a customer gets when the checkout sends no option id:
 * the admin's Manual Order Form has no advance radio and must still
 * produce a valid order, and an old cached checkout bundle would
 * otherwise hard-block.
 *
 * `null` when the admin has configured NO active option — the caller
 * then falls back to the legacy Settings rule.
 */
export async function getFirstActiveAdvanceOption(): Promise<
  PublicAdvanceOption | null
> {
  const doc = await AdvanceOption.findOne({
    ...NOT_THE_MARKER,
    isActive: true,
  }).sort({
    displayOrder: 1,
    name: 1,
  });
  return doc ? toPublicAdvanceOption(doc) : null;
}

export interface AdvanceOptionInput {
  name: string;
  percent: number;
  description?: string;
  isActive?: boolean;
  displayOrder?: number;
}

export async function createAdvanceOption(
  input: AdvanceOptionInput
): Promise<AdminAdvanceOption> {
  const name = input.name.trim();
  const existing = await AdvanceOption.findOne({
    ...NOT_THE_MARKER,
    name: new RegExp(`^${escapeRegExp(name)}$`, 'i'),
  });
  if (existing) {
    throw ApiError.badRequest('An advance option with this name already exists');
  }

  const doc = await AdvanceOption.create({
    name,
    percent: input.percent,
    description: input.description?.trim() ?? '',
    isActive: input.isActive ?? true,
    displayOrder: input.displayOrder ?? 0,
  });
  return toAdminAdvanceOption(doc);
}

export async function updateAdvanceOption(
  id: string,
  input: Partial<AdvanceOptionInput>
): Promise<AdminAdvanceOption> {
  const doc = await AdvanceOption.findOne({
    _id: id,
    ...NOT_THE_MARKER,
  });
  if (!doc) throw ApiError.notFound('Advance option not found');

  if (input.name !== undefined) {
    const name = input.name.trim();
    const clash = await AdvanceOption.findOne({
      ...NOT_THE_MARKER,
      _id: { $ne: id },
      name: new RegExp(`^${escapeRegExp(name)}$`, 'i'),
    });
    if (clash) {
      throw ApiError.badRequest(
        'An advance option with this name already exists'
      );
    }
    doc.name = name;
  }
  if (input.percent !== undefined) doc.percent = input.percent;
  if (input.description !== undefined) doc.description = input.description.trim();
  if (input.isActive !== undefined) doc.isActive = input.isActive;
  if (input.displayOrder !== undefined) doc.displayOrder = input.displayOrder;

  await doc.save();
  return toAdminAdvanceOption(doc);
}

export async function deleteAdvanceOption(id: string): Promise<void> {
  const doc = await AdvanceOption.findOneAndDelete({
    _id: id,
    ...NOT_THE_MARKER,
  });
  if (!doc) throw ApiError.notFound('Advance option not found');
}

/**
 * Escapes a string for safe use inside a RegExp.
 *
 * The option name comes from an admin, so it could contain a `.` or a
 * `(` — which would quietly widen the uniqueness check and reject
 * unrelated options. (A full ReDoS-safe escape for the characters that
 * matter in a literal search.)
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The name of the internal marker document.
 *
 * It has to be a valid option name (the schema requires 2–80 chars),
 * but it can never collide with a real option because the uniqueness
 * check skips the marker and the marker is filtered out of every
 * listing — and because the admin's duplicate-name check ignores it.
 */
const SEED_MARKER_NAME = '__seeded__';

/**
 * Creates the default advance option the first time the store needs one.
 *
 * THE SEED MIRRORS THE LEGACY SETTING — it does not invent a policy.
 *
 * The store had exactly one advance rule before this feature: the
 * `advancePaymentRequired` / `advancePaymentPercent` pair in Settings.
 * That pair stays in place as the FALLBACK (see `order.service.ts`), and
 * the seed turns it into a real option so the admin can see and edit it
 * on the new page.
 *
 * WHY IT DOES NOT SEED A "PAY FULL AMOUNT" OPTION
 *
 * That option did not exist before the deploy. Seeding it would offer
 * customers a terms change on day one — from "30% now, 70% on delivery"
 * to "100% now, 0% on delivery" — that nobody authorised. The admin
 * adds it deliberately from `/admin/advance-options`; the moment they
 * do, the customer sees the radio group.
 *
 * WHY THE SEED HAPPENS EXACTLY ONCE
 *
 * The store must not lose its advance options just because the admin
 * deleted them on purpose. If the seed ran on every request, emptying
 * the list in the admin panel would silently bring the default back.
 *
 * WHY THE MARKER LIVES IN THE DATABASE
 *
 * A module-level flag would be wrong in the other direction: it would
 * survive the database being emptied underneath us (a fresh install, a
 * restore from a dump, a truncated test database) and the default
 * would never be seeded again.
 */
export async function ensureDefaultAdvanceOptions(): Promise<void> {
  const marker = await AdvanceOption.findOne({
    name: SEED_MARKER_NAME,
  }).lean();

  if (marker) return; /* Already seeded. The admin owns the list now. */

  /* No marker — but the admin may have created options by hand before
   * the seed ever ran (a brand-new install where the admin got there
   * first). In that case the collection is NOT empty, so the default
   * would be a duplicate. Mark it as seeded and leave the list alone. */
  const count = await AdvanceOption.countDocuments(NOT_THE_MARKER);
  if (count > 0) {
    await AdvanceOption.create({
      name: SEED_MARKER_NAME,
      percent: 0,
      description:
        'Internal marker: the default advance option has been seeded.',
      isActive: false,
      displayOrder: 0,
      isSeedMarker: true,
    });
    return;
  }

  /* The legacy rule decides what — if anything — gets seeded. With the
   * legacy advance OFF, the store keeps its "no advance" behaviour and
   * NO option is created; only the marker. */
  const settings = await Settings.findById('global')
    .select('advancePaymentRequired advancePaymentPercent')
    .lean()
    .exec();

  const required = settings?.advancePaymentRequired === true;
  const percent = required
    ? Math.max(0, Math.min(Number(settings?.advancePaymentPercent) || 0, 100))
    : 0;

  const docs: Record<string, unknown>[] = [
    {
      name: SEED_MARKER_NAME,
      percent: 0,
      description:
        'Internal marker: the default advance option has been seeded.',
      isActive: false,
      displayOrder: 0,
      isSeedMarker: true,
    },
  ];

  if (required) {
    docs.unshift({
      name: `${percent}% Advance`,
      percent,
      description: 'Pay this percentage now, the rest on delivery.',
      isActive: true,
      displayOrder: 0,
      isSeedMarker: false,
    });
  }

  await AdvanceOption.insertMany(docs);
}

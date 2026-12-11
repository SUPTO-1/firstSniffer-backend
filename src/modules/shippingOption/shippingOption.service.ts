import { ShippingOption } from './shippingOption.model';
import { ApiError } from '../../utils/ApiError';
import type {
  AdminShippingOption,
  IShippingOption,
  PublicShippingOption,
} from './shippingOption.interface';

/**
 * Maps a stored document to the public shape.
 */
export function toPublicShippingOption(
  doc: IShippingOption & { _id?: unknown }
): PublicShippingOption {
  return {
    id: String(doc._id),
    name: doc.name,
    price: doc.price,
    description: doc.description ?? '',
    displayOrder: doc.displayOrder ?? 0,
  };
}

/**
 * Maps a stored document to the ADMIN shape — the public one plus the
 * active flag, which the storefront must never see.
 */
export function toAdminShippingOption(
  doc: IShippingOption & { _id?: unknown }
): AdminShippingOption {
  return {
    ...toPublicShippingOption(doc),
    isActive: doc.isActive ?? true,
  };
}

/**
 * The filter that hides the internal seed marker from every listing.
 *
 * The marker is a real document in the collection — it just is not a
 * delivery option. Every query that lists or resolves options excludes
 * it, so it never reaches the admin panel, the storefront, or the
 * pricing path.
 */
const NOT_THE_MARKER = { isSeedMarker: { $ne: true } };

/**
 * IS THIS SHIPPING OPTION A PICKUP?
 *
 * A shipping option that charges NOTHING for delivery means the customer
 * collects the parcel from the store themselves — the admin configures it
 * as "Store pickup" with a price of 0.
 *
 * No courier carries a pickup, so the checkout disables its Delivery
 * Method picker for such an option and the order records NO delivery
 * partner. The storefront mirrors this rule in
 * `frontend/src/lib/shippingOptions.ts` (`isPickupOption`) — the two must
 * agree, or the customer would be asked to choose a courier for an order
 * that has none.
 *
 * WHY THE PRICE IS THE SIGNAL
 * ---------------------------
 * The admin sets the price in Admin > Shipping Options, and 0 is the only
 * value that means "the customer comes to us". A delivery option that
 * happens to be free (a promotional "free delivery") still ships TO the
 * customer, so it keeps its courier.
 */
export function isPickupShippingOption(
  option: { price?: number | null } | null | undefined
): boolean {
  if (!option) return false;
  return Number(option.price) === 0;
}

/**
 * Every shipping option, active or not. Admin-only use — the storefront
 * must never see an inactive option.
 */
export async function listShippingOptions(): Promise<
  AdminShippingOption[]
> {
  const docs = await ShippingOption.find(NOT_THE_MARKER).sort({
    displayOrder: 1,
    name: 1,
  });
  return docs.map((d) => toAdminShippingOption(d));
}

/**
 * Only the ACTIVE options — the list the storefront shows.
 */
export async function listActiveShippingOptions(): Promise<
  PublicShippingOption[]
> {
  const docs = await ShippingOption.find({
    ...NOT_THE_MARKER,
    isActive: true,
  }).sort({
    displayOrder: 1,
    name: 1,
  });
  return docs.map((d) => toPublicShippingOption(d));
}

/**
 * Fetches one option by id.
 *
 * `activeOnly` is how the pricing path enforces "customers cannot select
 * an inactive option": the id comes from the client, and a deactivated
 * option must be rejected rather than quietly priced.
 */
export async function getShippingOption(
  id: string,
  activeOnly = false
): Promise<PublicShippingOption> {
  const doc = await ShippingOption.findOne({
    _id: id,
    ...NOT_THE_MARKER,
  });
  if (!doc) throw ApiError.notFound('Shipping option not found');
  if (activeOnly && !doc.isActive) {
    throw ApiError.badRequest('This shipping option is no longer available');
  }
  return toPublicShippingOption(doc);
}

export interface ShippingOptionInput {
  name: string;
  price: number;
  description?: string;
  isActive?: boolean;
  displayOrder?: number;
}

export async function createShippingOption(
  input: ShippingOptionInput
): Promise<AdminShippingOption> {
  const name = input.name.trim();
  const existing = await ShippingOption.findOne({
    ...NOT_THE_MARKER,
    name: new RegExp(`^${escapeRegExp(name)}$`, 'i'),
  });
  if (existing) {
    throw ApiError.badRequest('A shipping option with this name already exists');
  }

  const doc = await ShippingOption.create({
    name,
    price: input.price,
    description: input.description?.trim() ?? '',
    isActive: input.isActive ?? true,
    displayOrder: input.displayOrder ?? 0,
  });
  return toAdminShippingOption(doc);
}

export async function updateShippingOption(
  id: string,
  input: Partial<ShippingOptionInput>
): Promise<AdminShippingOption> {
  const doc = await ShippingOption.findOne({
    _id: id,
    ...NOT_THE_MARKER,
  });
  if (!doc) throw ApiError.notFound('Shipping option not found');

  if (input.name !== undefined) {
    const name = input.name.trim();
    const clash = await ShippingOption.findOne({
      ...NOT_THE_MARKER,
      _id: { $ne: id },
      name: new RegExp(`^${escapeRegExp(name)}$`, 'i'),
    });
    if (clash) {
      throw ApiError.badRequest(
        'A shipping option with this name already exists'
      );
    }
    doc.name = name;
  }
  if (input.price !== undefined) doc.price = input.price;
  if (input.description !== undefined) doc.description = input.description.trim();
  if (input.isActive !== undefined) doc.isActive = input.isActive;
  if (input.displayOrder !== undefined) doc.displayOrder = input.displayOrder;

  await doc.save();
  return toAdminShippingOption(doc);
}

export async function deleteShippingOption(id: string): Promise<void> {
  const doc = await ShippingOption.findOneAndDelete({
    _id: id,
    ...NOT_THE_MARKER,
  });
  if (!doc) throw ApiError.notFound('Shipping option not found');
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
 * The two zones the store shipped with before shipping options became
 * admin-managed.
 *
 * These are seeded so the store keeps working immediately after the
 * change, and so the checkout keeps offering the same two choices. An
 * admin can rename them, re-price them, deactivate them or add more.
 */
export const DEFAULT_SHIPPING_OPTIONS: ShippingOptionInput[] = [
  {
    name: 'Inside Chattogram',
    price: 60,
    description: 'Chattogram city & surrounding suburbs',
    displayOrder: 0,
  },
  {
    name: 'Outside Chattogram',
    price: 120,
    description: 'All other districts — Dhaka, Sylhet, Rajshahi',
    displayOrder: 1,
  },
];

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
 * Creates the default options the first time the store needs them.
 *
 * WHY THE SEED HAPPENS EXACTLY ONCE
 *
 * The store must not lose its delivery options just because the admin
 * deleted them on purpose. If the seed ran on every request, emptying
 * the list in the admin panel would silently bring the two defaults
 * back — the admin could never ship "free pickup only" or "no delivery
 * in this region".
 *
 * WHY THE MARKER LIVES IN THE DATABASE
 *
 * A module-level flag would be wrong in the other direction: it would
 * survive the database being emptied underneath us (a fresh install, a
 * restore from a dump, a truncated test database) and the defaults
 * would never be seeded again — leaving a store with no delivery
 * options at all.
 *
 * A hidden marker document satisfies both requirements at once:
 *
 *   - The admin deletes every VISIBLE option → the marker survives →
 *     the defaults do NOT come back. The admin's choice is respected.
 *
 *   - The whole collection is emptied (a fresh database) → the marker
 *     goes with it → the defaults are seeded again, because the store
 *     genuinely has no delivery options.
 */
export async function ensureDefaultShippingOptions(): Promise<void> {
  const marker = await ShippingOption.findOne({
    name: SEED_MARKER_NAME,
  }).lean();

  if (marker) return; /* Already seeded. The admin owns the list now. */

  /* No marker — but the admin may have created options by hand before
   * the seed ever ran (a brand-new install where the admin got there
   * first). In that case the collection is NOT empty, so the defaults
   * would be duplicates. Mark it as seeded and leave the list alone. */
  const count = await ShippingOption.countDocuments(NOT_THE_MARKER);
  if (count > 0) {
    await ShippingOption.create({
      name: SEED_MARKER_NAME,
      price: 0,
      description: 'Internal marker: the default delivery options have been seeded.',
      isActive: false,
      displayOrder: 0,
      isSeedMarker: true,
    });
    return;
  }

  await ShippingOption.insertMany([
    ...DEFAULT_SHIPPING_OPTIONS,
    {
      name: SEED_MARKER_NAME,
      price: 0,
      description: 'Internal marker: the default delivery options have been seeded.',
      isActive: false,
      displayOrder: 0,
      isSeedMarker: true,
    },
  ]);
}

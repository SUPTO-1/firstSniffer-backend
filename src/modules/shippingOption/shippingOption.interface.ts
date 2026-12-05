import type { Document } from 'mongoose';

/**
 * A shipping option the admin has configured.
 *
 * WHY A COLLECTION AND NOT TWO SETTINGS FIELDS
 *
 * The store used to have exactly two zones (inside/outside Chattogram)
 * hardcoded as `insideCtgCharge` and `outsideCtgCharge` in Settings.
 * Making them admin-managed means an UNBOUNDED list the admin can grow
 * ("Express Delivery", "Same-Day", "Free Pickup"), so a fixed pair of
 * scalars cannot express it.
 *
 * The price lives HERE, on the option, and is read from the database
 * when an order is priced. The client sends only the option's id — never
 * a price — so a tampered request cannot change what the customer is
 * charged.
 */
export interface IShippingOption {
  _id: unknown;

  /**
   * The label shown to the customer, e.g. "Inside Chattogram" or
   * "Express Delivery".
   */
  name: string;

  /**
   * The delivery charge in taka. Always read from the database at
   * pricing time — never from the request body.
   */
  price: number;

  /**
   * A short explanation shown under the name, e.g. "Chattogram city &
   * surrounding suburbs". Optional.
   */
  description: string;

  /**
   * Whether customers may choose this option.
   *
   * An INACTIVE option is hidden from the storefront entirely and
   * rejected by the pricing path — a customer cannot select one by
   * sending its id directly.
   */
  isActive: boolean;

  /**
   * The order in which the options are listed at checkout. Lower first.
   */
  displayOrder: number;

  /**
   * TRUE ONLY on the internal "the default options have been seeded"
   * marker document. A real option never has this set.
   *
   * WHY IT EXISTS
   * --------------
   * The defaults must be seeded exactly once — otherwise an admin who
   * deliberately deletes every delivery option would silently get the
   * two defaults back. But "has it been seeded" has to live in the
   * DATABASE, not in a module variable, because the database can be
   * emptied underneath us (a fresh install, a restore from a dump, a
   * truncated test database) and the defaults must be seeded again then.
   *
   * A hidden marker row satisfies both: it survives the admin deleting
   * the visible options, and it disappears with the rest of the
   * collection when the database itself is reset.
   *
   * Every query that lists or resolves options filters it out — see
   * `shippingOption.service.ts`.
   */
  isSeedMarker: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export type ShippingOptionDoc = IShippingOption & Document & { _id: unknown };

/**
 * The public shape the storefront sees.
 *
 * There is NO admin-only field on it, so this is safe to return from the
 * public endpoint. The internal `displayOrder` is included because the
 * storefront sorts by it.
 */
export interface PublicShippingOption {
  id: string;
  name: string;
  price: number;
  description: string;
  displayOrder: number;
}

/**
 * The ADMIN shape — the public one plus the active flag.
 *
 * The admin list needs `isActive` to render the status badge and to
 * offer an activate/deactivate toggle. The public endpoint returns
 * active options only, so this shape is admin-only.
 */
export interface AdminShippingOption extends PublicShippingOption {
  isActive: boolean;
}

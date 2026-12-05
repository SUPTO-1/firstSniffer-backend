import type { Document } from 'mongoose';

/**
 * An advance-payment option the admin has configured.
 *
 * WHY A COLLECTION AND NOT TWO SETTINGS FIELDS
 *
 * The store used to have exactly ONE advance rule, stored as
 * `advancePaymentRequired` / `advancePaymentPercent` in Settings. That
 * can express one rule only. The admin now needs SEVERAL rules live at
 * the same time — "30% advance" AND "pay the full amount" — and the
 * customer picks one at checkout, so a fixed pair of scalars cannot
 * express it.
 *
 * The percentage lives HERE, on the option, and is read from the
 * database when the order is priced. The client sends only the option's
 * id — never a percentage — so a tampered request cannot change what the
 * customer is charged.
 */
export interface IAdvanceOption {
  _id: unknown;

  /**
   * The label shown to the customer, e.g. "30% Advance" or "Pay Full
   * Amount".
   */
  name: string;

  /**
   * The percentage of the total to be paid up front, 0–100.
   *
   * `0` IS VALID and means something specific: "pay the WHOLE amount up
   * front" (see `payFullAmount` on the payment snapshot). It is NOT the
   * same as "no advance at all" — that is what the legacy Settings
   * fallback means, and the two must never be confused.
   */
  percent: number;

  /**
   * A short explanation shown under the name, e.g. "Secure your order
   * early — the rest on delivery". Optional.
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
   *
   * The FIRST active option is the store's default — the one a customer
   * gets when the checkout sends no id (the admin's manual order form,
   * or an old cached checkout bundle).
   */
  displayOrder: number;

  /**
   * TRUE ONLY on the internal "the default option has been seeded"
   * marker document. A real option never has this set.
   *
   * WHY IT EXISTS
   * --------------
   * The seed must run exactly once — otherwise an admin who deliberately
   * deletes every advance option would silently get the default back.
   * But "has it been seeded" has to live in the DATABASE, not in a
   * module variable, because the database can be emptied underneath us
   * (a fresh install, a restore from a dump, a truncated test database)
   * and the default must be seeded again then.
   *
   * A hidden marker row satisfies both: it survives an admin deleting
   * the visible options, and it disappears with the rest of the
   * collection when the database itself is reset.
   *
   * Every query that lists or resolves options filters it out — see
   * `advanceOption.service.ts`.
   */
  isSeedMarker: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export type AdvanceOptionDoc = IAdvanceOption & Document & { _id: unknown };

/**
 * The public shape the storefront sees.
 *
 * There is NO admin-only field on it, so this is safe to return from the
 * public endpoint. The internal `displayOrder` is included because the
 * storefront sorts by it and pre-selects the first one.
 */
export interface PublicAdvanceOption {
  id: string;
  name: string;
  percent: number;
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
export interface AdminAdvanceOption extends PublicAdvanceOption {
  isActive: boolean;
}

/**
 * THE DELIVERY PARTNERS
 * =====================
 *
 * A delivery PARTNER is WHO carries the parcel (CarryBee, Pathao).
 * A delivery OPTION is WHAT IT COSTS (Inside Chattogram ৳60, Outside
 * Chattogram ৳120). They are two different questions the customer
 * answers at the same point in checkout, and they are kept apart for
 * exactly that reason — a partner choice never changes the price, and
 * a price change never changes the partner.
 *
 * THE PARTNERS ARE STATIC
 * -----------------------
 * They live in the code, not in the database, and there is no admin
 * screen for them. This is the same trade-off the legal documents
 * make, for a similar reason: the set of couriers the store works
 * with is a business fact that changes rarely, and when it changes it
 * should change with a reviewed, versioned deployment rather than with
 * a click in a panel.
 *
 * WHY NOT ADMIN-MANAGED
 * ---------------------
 * A delivery partner is not store copy. It is a commitment to the
 * customer about who carries their parcel and how fast it arrives, and
 * it appears in the order record and in the invoice. Letting it be
 * edited at runtime means the storefront could offer a courier that
 * the operations side has not actually agreed to — and the seeded
 * defaults would quietly reappear every time the collection was
 * emptied, the same problem the shipping options had before they got
 * their seed marker.
 *
 * WHY THERE IS STILL AN ID
 * ------------------------
 * The storefront sends an id with the order, and the server resolves
 * that id against this list. The id is not a database id — it is a
 * stable slug (`carrybee`, `pathao`). It exists so the request carries
 * a VALUE rather than a name, and so an unknown id is rejected
 * outright instead of being accepted and snapshotted as-is.
 */

/** The two partners the store ships with. */
export type DeliveryPartnerId = 'carrybee' | 'pathao';

/** The shape the storefront and the order snapshot share. */
export interface IDeliveryPartner {
  /** The stable slug sent with the order. */
  id: DeliveryPartnerId;
  /** The courier's name, e.g. `CarryBee`. */
  name: string;
  /**
   * A short label under the name, e.g. `Our Preferred Delivery Partner`.
   */
  tagline: string;
  /**
   * The longer explanation shown under the option and on the
   * "Our Shipping Partners" modal.
   */
  description: string;
  /**
   * TRUE for the partner the store recommends. The recommended one is
   * pre-selected at checkout and marked with a badge.
   */
  isRecommended: boolean;
  /** The order the options are listed in. */
  displayOrder: number;
}

/**
 * The frozen record on an order.
 *
 * This is the authoritative statement of which courier carried the
 * parcel. It is resolved from the static list at order time, so a
 * later change to the code cannot rewrite what an existing order says.
 */
export interface IDeliveryPartnerSnapshot {
  id: string;
  name: string;
  tagline: string;
  isRecommended: boolean;
}

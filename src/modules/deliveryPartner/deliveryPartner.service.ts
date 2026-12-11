import { ApiError } from '../../utils/ApiError';
import type {
  DeliveryPartnerId,
  IDeliveryPartner,
  IDeliveryPartnerSnapshot,
} from './deliveryPartner.interface';

/**
 * THE DELIVERY PARTNERS
 * =====================
 *
 * TWO partners, defined in the code. There is no database collection,
 * no admin screen and no seed step — the list below IS the list.
 *
 * WHY THEY ARE STATIC
 * -------------------
 * The store works with CarryBee and Pathao. That set changes rarely,
 * and when it does the change should ship with a reviewed deployment
 * rather than a click in a panel — the same reasoning the legal
 * documents follow. See `deliveryPartner.interface.ts` for the longer
 * version of the argument.
 *
 * WHY A SLUG AND NOT A NAME
 * -------------------------
 * The storefront sends `id`, and the server resolves it against this
 * list. An unknown id is REJECTED rather than accepted, so a tampered
 * request cannot make an order claim it went by a courier the store
 * does not use.
 */

/**
 * The partners, in the order they are listed at checkout.
 *
 * `CarryBee` is the recommended one — it is pre-selected at checkout,
 * carries the "Recommended" badge, and is what the store recommends in
 * the "Our Shipping Partners" modal.
 */
export const DELIVERY_PARTNERS: IDeliveryPartner[] = [
  {
    id: 'carrybee',
    name: 'CarryBee',
    tagline: 'Our Preferred Delivery Partner',
    description:
      'Based on our delivery experience so far, CarryBee has been the fastest delivery option for our parcels. We recommend choosing CarryBee for a quicker and more convenient delivery experience.',
    isRecommended: true,
    displayOrder: 0,
  },
  {
    id: 'pathao',
    name: 'Pathao',
    tagline: 'Alternative Delivery Partner',
    description:
      'Pathao is another reliable delivery option available at First Sniffer. Customers can choose Pathao as an alternative according to their preference.',
    isRecommended: false,
    displayOrder: 1,
  },
];

/**
 * The partner the store RECOMMENDS — the one the checkout pre-selects.
 *
 * Returns `null` only if the list is emptied in code, which is a
 * valid state: the checkout then simply does not pre-select anything
 * and the customer picks.
 */
export function getRecommendedDeliveryPartner(): IDeliveryPartner | null {
  return DELIVERY_PARTNERS.find((p) => p.isRecommended) ?? null;
}

/**
 * Resolves the partner id the customer sent into the frozen snapshot
 * that goes on the order.
 *
 * WHY IT IS RESOLVED SERVER-SIDE
 * ------------------------------
 * The client sends an id. The NAME comes from this list, so a tampered
 * request cannot make the order claim it went by "Free Express" — and
 * the snapshot on the order always matches what the storefront showed.
 *
 * When no id is sent (an admin entering an order by hand, an older
 * storefront payload), the recommended partner is used, so the order
 * still records a sensible courier.
 *
 * A PICKUP HAS NO PARTNER
 * -----------------------
 * A shipping option priced at ৳0 means the customer collects the parcel
 * from the store — nobody carries it, so there is no courier to record.
 * The storefront disables its Delivery Method picker for such an option
 * and sends no id; the order then carries NO partner snapshot, so the
 * admin order detail does not claim a courier delivered a pickup.
 *
 * `isPickup` is passed in rather than looked up here, because the
 * shipping option is resolved by the caller — this module has no
 * business querying the ShippingOption collection.
 */
export function resolveDeliveryPartner(
  deliveryPartnerId?: string,
  isPickup = false
): IDeliveryPartnerSnapshot | null {
  const partners = DELIVERY_PARTNERS;

  /* A pickup is collected by the customer — no courier is involved, so
   * no partner is recorded. The id is ignored even if one was sent. */
  if (isPickup) return null;

  if (deliveryPartnerId) {
    const match = partners.find((p) => p.id === deliveryPartnerId);
    if (!match) {
      throw ApiError.badRequest('Choose a delivery partner');
    }
    return {
      id: match.id,
      name: match.name,
      tagline: match.tagline,
      isRecommended: match.isRecommended,
    };
  }

  const recommended = getRecommendedDeliveryPartner() ?? partners[0] ?? null;

  if (!recommended) {
    throw ApiError.badRequest(
      'No delivery partner is available. Please contact us.'
    );
  }

  return {
    id: recommended.id,
    name: recommended.name,
    tagline: recommended.tagline,
    isRecommended: recommended.isRecommended,
  };
}

/**
 * The delivery partners the storefront shows.
 *
 * The whole list — there is no active/inactive split, because there is
 * nothing to deactivate. Removing a partner from the code removes it
 * from the checkout on the next deploy.
 */
export function listDeliveryPartners(): IDeliveryPartner[] {
  return DELIVERY_PARTNERS;
}

/**
 * The slug of every known partner.
 *
 * Exported so the request validation can reject an unknown id at the
 * schema layer, before any order work is done.
 */
export const DELIVERY_PARTNER_IDS: DeliveryPartnerId[] =
  DELIVERY_PARTNERS.map((p) => p.id);

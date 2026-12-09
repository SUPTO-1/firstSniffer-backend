import type { Document, Types } from 'mongoose';
import type { QueryConfig } from '../../utils/queryBuilder';
import type { PublicUser } from '../user/user.interface';
import type { PublicPaymentMethod } from '../paymentMethod/paymentMethod.interface';
import type { ProductSize, ShippingZoneId } from '../_shared/validation';
import type { IDeliveryPartnerSnapshot } from '../deliveryPartner/deliveryPartner.interface';

export type OrderStatus =
  | 'pending'
  | 'confirmed'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'returned';

export type PaymentStatus =
  | 'unpaid'
  | 'pending_verification'
  | 'paid'
  | 'refunded'
  | 'failed';

export type OrderSource = 'online' | 'manual';

export interface IProductSnapshotImage {
  url: string;
  fileId: string;
}

/** Which batch a stock movement belongs to, and how much it moved. */
export interface IStockAllocation {
  batch: Types.ObjectId;
  millilitres: number;
}

/**
 * Immutable snapshot of the ATOMIZER (the bottle) chosen for a line.
 *
 * The atomizer is a real, priced part of the order: its
 * `additionalPrice` is charged per bottle on top of the fragrance
 * variant price, and that charge is part of the line's `unitPrice`.
 *
 * It is stored as a SNAPSHOT — name, image, size and the price actually
 * charged — for the same reason `productSnapshot` is: an admin editing
 * an atomizer's price later must not rewrite the terms of an order that
 * has already been placed. The order keeps the price the customer
 * agreed to.
 */
export interface IAtomizerSnapshot {
  id: string;
  name: string;
  slug: string;
  image: string;
  /** The atomizer's own size string as stored, e.g. "10" or "10ml". */
  size: string;
  /** The per-bottle add-on that was CHARGED, in ৳. */
  additionalPrice: number;
  /**
   * The name the CUSTOMER gave this bottle, e.g. "Rahim's Hawas".
   *
   * OPTIONAL, and free text — the customer writes it themselves, so it is
   * whatever they typed, not a value from any list.
   *
   * It lives on the ORDER, never on the Atomizer document: it describes
   * THIS customer's bottle on THIS order, so two customers buying the same
   * atomizer can each name theirs differently. The `Atomizer` catalogue
   * has no nickname field and must not grow one.
   *
   * It is a snapshot value like the rest of this interface: the name the
   * customer wrote is frozen onto the order, so an admin editing the order
   * later cannot rewrite what the customer asked for.
   */
  nickname?: string;
}

/**
 * Immutable snapshot of the shipping option the customer chose.
 *
 * Stored as a snapshot, not a reference, for the same reason
 * `productSnapshot` and `atomizer` are: an admin renaming or re-pricing
 * a shipping option later must NOT rewrite the terms of an order that
 * has already been placed. The invoice and the order detail read this,
 * never the live ShippingOption document.
 *
 * Absent on orders placed BEFORE shipping options became admin-managed —
 * those orders keep the old `shippingZone` + `shippingCharge` pair.
 */
export interface IShippingSnapshot {
  id: string;
  name: string;
  description: string;
  /** The charge that was actually applied, in ৳. */
  price: number;
}

export interface IOrderItem {
  product: Types.ObjectId;
  size: ProductSize;
  /** How many bottles of this size were bought. */
  quantity: number;
  /** TOTAL ml dispensed = sizeInMl(size) × quantity. */
  millilitres: number;
  /** Price of ONE bottle (per decant unit), not a per-ml rate. */
  unitPrice: number;
  totalPrice: number;
  productSnapshot: {
    name: string;
    slug: string;
    image: IProductSnapshotImage;
  };
  /**
   * The bottle the customer chose for this line.
   *
   * REQUIRED for online orders — the storefront makes the customer pick
   * a compatible atomizer before checkout, and the backend refuses a
   * line that has none.
   */
  atomizer: IAtomizerSnapshot;
  /** Which batches this line drew stock from — enables exact restoration. */
  stockAllocations: IStockAllocation[];
}

export interface IOrderCombo {
  combo: Types.ObjectId;
  name: string;
  slug: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  components: {
    product: Types.ObjectId;
    size: ProductSize;
    ml: number;
    stockAllocations: IStockAllocation[];
  }[];
}

export interface IShippingAddressSnapshot {
  label?: string;
  district: string;
  area: string;
  address: string;
}

/**
 * Immutable snapshot of a guest buyer's checkout details.
 *
 * Stored ON the order so the record of what the shopper typed survives
 * any later edit, merge, or deactivation of the guest `User` row.
 */
export interface IGuestInfo {
  name: string;
  /** Required — the only guaranteed way to reach a guest for delivery. */
  phone: string;
  email?: string | null;
  label?: string;
  district: string;
  area: string;
  address: string;
}

/**
 * Payment evidence captured at checkout — the mobile the money was sent
 * FROM and the TrxID.
 *
 * The storefront has always collected these two fields, but they were
 * never sent to the backend, so the admin had to ask every customer for
 * them again over the phone. Storing them makes manual payment
 * verification possible from the order detail alone.
 */
export interface IPaymentDetails {
  senderMobile?: string;
  transactionId?: string;
}

/**
 * Immutable snapshot of the payment configuration at order-creation time.
 *
 * WHY A SNAPSHOT: the advance percentage is admin-configurable per
 * payment method. If an order read the LIVE `PaymentMethod` record at
 * every point in its life, editing that config would silently rewrite
 * the terms of every historical order — changing how much a customer
 * owes, changing what the confirmation email said, and changing what
 * the admin's verification screen compares against.
 *
 * Everything downstream reads THIS snapshot, never the live config:
 * - the confirmation email,
 * - the admin order detail dialog,
 * - the payment-verification comparison.
 */
export interface IPaymentSnapshot {
  /** The method's display name at order time. */
  methodName: string;
  /** The method's type (`bkash`, `nagad`, `cod`, …) at order time. */
  methodType: string;
  /** Whether an advance was required at order time. */
  advanceRequired: boolean;
  /** The advance percentage at order time (0 when not required). */
  advancePercent: number;
  /**
   * The authoritative advance amount in BDT, computed by the backend at
   * creation time. This is the number the customer must pay up front.
   */
  advanceAmount: number;
  /** What is still payable on delivery. */
  remainingOnDelivery: number;
  /** The order's final payable total at order time. */
  totalAmount: number;
  /** The account number the customer was told to pay to. */
  accountNumber?: string;
  /** The account name the customer was told to pay to. */
  accountName?: string;
  /** The admin-authored instructions shown to the customer. */
  instructions?: string[];
  /**
   * TRUE when the WHOLE amount is due up front — the "Pay Full Amount"
   * option.
   *
   * This is the ONLY thing that distinguishes a 0% "pay in full" option
   * from "no advance at all". Without it, the two read identically and
   * the storefront would tell the customer to send ৳0 up front for an
   * option labelled "Pay Full Amount".
   */
  payFullAmount?: boolean;
  /**
   * The id of the advance option the customer chose. Null for a legacy
   * order, or one priced by the admin's per-order override.
   */
  advanceOptionId?: string | null;
  /**
   * The option's label at order time — a later rename never rewrites
   * what the customer read.
   */
  advanceOptionName?: string;
  /**
   * The option's description at order time — so the email still shows
   * the customer what they were shown.
   */
  advanceOptionDescription?: string;
}

export interface IOrder {
  orderNumber: string;
  invoiceNumber?: string | null;
  /**
   * The customer account this order belongs to. Present for registered
   * customers AND guests (guests get a real `User` row with
   * `isGuest: true`), but optional so an order survives the removal of
   * that row.
   */
  customer?: Types.ObjectId | null;
  /**
   * Immutable snapshot of a guest buyer's details. Present on guest
   * orders only; `null`/absent for registered and manual orders.
   */
  guestInfo?: IGuestInfo | null;
  orderSource: OrderSource;
  items: IOrderItem[];
  combos: IOrderCombo[];
  subtotal: number;
  discount: number;
  couponCode?: string | null;
  couponRef?: Types.ObjectId | null;
  shippingCharge: number;
  /**
   * The delivery zone the order was quoted and charged on.
   *
   * `'inside-ctg'` = Chattogram city and its suburbs (the cheaper
   * rate); `'outside-ctg'` = every other district.
   *
   * KEPT FOR BACK-COMPATIBILITY. Shipping options are now admin-managed
   * rows in the `ShippingOption` collection, and `shippingSnapshot` is
   * the authoritative record for new orders. This field stays on the
   * order so one placed before that change still reads correctly.
   */
  shippingZone: ShippingZoneId;
  /**
   * The shipping option this order was priced on, frozen at creation.
   * Absent on orders placed before shipping options became admin-managed.
   */
  shippingSnapshot?: IShippingSnapshot | null;
  /**
   * The courier that carries this parcel, frozen at creation.
   *
   * This is a SNAPSHOT rather than a live read of the static partner
   * list: the order must record which courier actually carried the
   * parcel, even if the list in the code changes later. It follows the
   * same precedent as `shippingSnapshot` and `productSnapshot`.
   *
   * Absent on orders placed before delivery partners existed.
   */
  deliveryPartnerSnapshot?: IDeliveryPartnerSnapshot | null;
  total: number;
  paidAmount: number;
  paymentMethod?: Types.ObjectId | null;
  paymentStatus: PaymentStatus;
  orderStatus: OrderStatus;
  shippingAddress: IShippingAddressSnapshot;
  notes?: string;
  /**
   * Payment evidence supplied at checkout — sender mobile + TrxID. Lets
   * the admin verify a mobile-money payment from the order detail alone.
   */
  paymentDetails?: IPaymentDetails;
  /**
   * Frozen copy of the payment configuration used when the order was
   * placed. Authoritative for every later read of this order's payment
   * terms.
   */
  paymentSnapshot?: IPaymentSnapshot;
  /**
   * A per-order advance percentage set by an admin, deviating from the
   * store-wide rule for this order only.
   *
   * `null` / absent means "no override — the global rule applies".
   */
  advancePaymentPercentOverride?: number | null;
  /**
   * When the order confirmation email was sent.
   *
   * Claimed ATOMICALLY before the send so a duplicate trigger (a retried
   * request, a concurrent admin action) can never produce a second
   * email.
   */
  confirmationEmailSentAt?: Date | null;
  /**
   * Why the confirmation email was NOT delivered.
   *
   * A failed send RELEASES the `confirmationEmailSentAt` claim and writes
   * the reason here. Without this the order would be permanently marked as
   * "email sent" after a single transient failure (a quota exhaustion, a
   * network blip), and the customer would silently never receive their
   * confirmation.
   */
  confirmationEmailError?: string | null;
  /**
   * When the new-order notification to the STORE was sent.
   *
   * The customer gets a confirmation; the shop owner gets an "a new order
   * has come in" alert. This is the atomic claim for that alert — taken
   * before the send, released again if the provider rejects it.
   */
  adminNotificationSentAt?: Date | null;
  /**
   * Why the new-order notification to the store was NOT delivered.
   *
   * A failed send RELEASES the `adminNotificationSentAt` claim and
   * writes the reason here, so a transient provider failure never
   * permanently silences the shop's order alerts.
   */
  adminNotificationError?: string | null;
  /**
   * Per-status email delivery state.
   *
   * `sentAt` is the atomic CLAIM: it is taken before the email goes
   * out and released again if the provider rejects it, so a status can
   * never produce two emails and a failure never becomes permanent.
   *
   * Only the statuses that actually notify the customer have an entry.
   */
  statusEmails?: {
    shipped?: { sentAt?: Date | null; error?: string | null } | null;
    cancelled?: { sentAt?: Date | null; error?: string | null } | null;
  } | null;
  /**
   * WHEN the order reached each status.
   *
   * `placedAt` is the "pending" step's time (written at creation).
   * The remaining fields are stamped atomically alongside `orderStatus`
   * on the transition that reached them.
   */
  placedAt?: Date | null;
  confirmedAt?: Date | null;
  processingAt?: Date | null;
  shippedAt?: Date | null;
  deliveredAt?: Date | null;
  cancelledAt?: Date | null;
  returnedAt?: Date | null;
  inventoryReversed?: boolean;
  /**
   * Set true the first time this order's COUPON use is released.
   *
   * A coupon's use is consumed when the order is placed. If the order is
   * cancelled or returned it never completed, so the use is given back —
   * otherwise a `usageLimit: 1` coupon is burned by a dead order.
   *
   * Claimed atomically so two concurrent cancel requests cannot both
   * release the same use.
   */
  couponReleased?: boolean;
  /** Client idempotency key — unique, sparse. */
  idempotencyKey?: string | null;
  /**
   * High-entropy public token for anonymous order lookup. Present on
   * guest orders; the human-readable `orderNumber` is NOT suitable
   * because it is sequential and guessable.
   */
  publicToken?: string | null;
  /**
   * The authenticated actor that created the order (admin for manual
   * orders, customer for online orders). Absent for guest orders — never
   * filled with an admin id to paper over the absence.
   */
  createdBy?: Types.ObjectId | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export type OrderDoc = IOrder & Document & { _id: unknown };

export interface PublicOrderItem {
  product: { id: string; name: string; slug: string; image?: IProductSnapshotImage };
  size: ProductSize;
  /** How many bottles of this size were bought. */
  quantity: number;
  /** TOTAL ml dispensed on this line. */
  millilitres: number;
  /** Price of ONE bottle (per decant unit), including the atomizer add-on. */
  unitPrice: number;
  totalPrice: number;
  /** The bottle the customer chose, and what it was charged at. */
  atomizer?: IAtomizerSnapshot;
  /** Which batches this line drew stock from. */
  stockAllocations: { batch: string; millilitres: number }[];
}

export interface PublicOrderCombo {
  combo: { id: string; name: string; slug: string };
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  components: {
    product: string;
    size: ProductSize;
    ml: number;
    /** Which batches this component drew stock from. */
    stockAllocations?: { batch: string; millilitres: number }[];
  }[];
}

export interface PublicOrder {
  id: string;
  orderNumber: string;
  invoiceNumber?: string | null;
  customer: PublicUser | string; // populated on detail/list, bare id on others
  /**
   * Immutable snapshot of a guest buyer's details. Present on guest
   * orders only — the storefront receipt and the admin order detail
   * dialog read this when `customer` is not a populated account.
   */
  guestInfo?: IGuestInfo | null;
  /** True when this order was placed without an account. */
  isGuestOrder?: boolean;
  /**
   * The secure tracking token. Returned to the buyer (and to admins) so
   * the order can be looked up anonymously. It is the capability that
   * protects the order from enumeration — the sequential `orderNumber`
   * is not.
   */
  publicToken?: string | null;
  orderSource: OrderSource;
  items: PublicOrderItem[];
  combos: PublicOrderCombo[];
  subtotal: number;
  discount: number;
  couponCode?: string | null;
  shippingCharge: number;
  /**
   * The delivery zone this order was priced on. Exposed so the storefront
   * receipt and the admin order dialog can show the rate the customer was
   * quoted, not just the amount.
   */
  shippingZone: ShippingZoneId;
  /**
   * The shipping option this order was priced on, frozen at creation.
   * Absent on orders placed before shipping options became admin-managed.
   */
  shippingSnapshot?: IShippingSnapshot | null;
  /**
   * The courier that carries this parcel, frozen at creation.
   *
   * This is a SNAPSHOT rather than a live read of the static partner
   * list: the order must record which courier actually carried the
   * parcel, even if the list in the code changes later. It follows the
   * same precedent as `shippingSnapshot` and `productSnapshot`.
   *
   * Absent on orders placed before delivery partners existed.
   */
  deliveryPartnerSnapshot?: IDeliveryPartnerSnapshot | null;
  total: number;
  paymentMethod?: PublicPaymentMethod | null;
  paymentStatus: PaymentStatus;
  orderStatus: OrderStatus;
  shippingAddress: IShippingAddressSnapshot;
  notes?: string;
  /**
   * Payment evidence supplied at checkout — sender mobile + TrxID.
   * Surfaced in the admin order detail dialog for payment verification.
   */
  paymentDetails?: IPaymentDetails | null;
  /**
   * Frozen payment configuration for this order. Read by the admin
   * order detail dialog and the storefront receipt so both show the
   * terms the customer actually agreed to.
   */
  paymentSnapshot?: IPaymentSnapshot | null;
  /**
   * A per-order advance percentage set by an admin. Admin-only — the
   * order detail dialog shows it as a "custom advance" badge.
   */
  advancePaymentPercentOverride?: number | null;
  /**
   * Whether the confirmation email was delivered, and why not if it
   * failed. Admin-only — surfaced in the order detail dialog so the
   * dashboard can show "confirmation email failed" and offer a resend.
   */
  confirmationEmailSentAt?: Date | null;
  confirmationEmailError?: string | null;
  /**
   * Whether the new-order notification to the STORE was delivered, and
   * why not if it failed. Admin-only — surfaced in the order detail
   * dialog so the dashboard can show that the store alert is outstanding.
   */
  adminNotificationSentAt?: Date | null;
  adminNotificationError?: string | null;
  /**
   * Per-status email delivery state. Admin-only — surfaced in the
   * order detail dialog so the dashboard can show whether the dispatch
   * and cancellation notices actually went out.
   */
  statusEmails?: {
    shipped?: { sentAt?: string | null; error?: string | null };
    cancelled?: { sentAt?: string | null; error?: string | null };
  } | null;
  /**
   * The per-status timestamps, surfaced so the storefront can show the
   * customer WHEN each step of their order happened.
   *
   * `placedAt` falls back to `createdAt` for orders created before the
   * field existed, so the first step is never blank for a legacy order.
   */
  statusTimestamps?: {
    placedAt?: string | null;
    confirmedAt?: string | null;
    processingAt?: string | null;
    shippedAt?: string | null;
    deliveredAt?: string | null;
    cancelledAt?: string | null;
    returnedAt?: string | null;
  };
  inventoryReversed?: boolean;
  paidAmount: number;
  createdBy: { id: string; name: string };
  /**
   * The order lines this customer has ALREADY reviewed, as
   * `"<productId>:<size>"` keys.
   *
   * Populated ONLY on the customer's own orders feed (`GET /users/me/orders`)
   * — the storefront uses it to decide where to show a "Write a review"
   * button. The admin order view never needs it, so it is left undefined
   * there rather than queried.
   */
  reviewedItemKeys?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export const ORDER_QUERY_CONFIG: QueryConfig = {
  searchFields: ['orderNumber', 'invoiceNumber', 'notes'],
  allowedFilters: {
    orderSource: 'enum:online,manual',
    paymentStatus: 'enum:unpaid,pending_verification,paid,refunded,failed',
    orderStatus: 'enum:pending,confirmed,processing,shipped,delivered,cancelled,returned',
    customer: 'objectId',
    createdAt: { type: 'dateRange', from: 'from', to: 'to' },
  },
  defaultSort: '-createdAt',
  maxLimit: 100,
};

/* Order-status state machine — see plan §6.1 */
export const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['processing', 'cancelled'],
  processing: ['shipped', 'cancelled'],
  shipped: ['delivered', 'returned'],
  delivered: ['returned'],
  cancelled: [],
  returned: [],
};

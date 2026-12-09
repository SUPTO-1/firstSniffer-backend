import mongoose, { Schema, type Model } from 'mongoose';
import {
  generateInvoiceNumber,
  generateOrderNumber,
} from '../_shared/orderNumber';
import type {
  IOrder,
  IOrderItem,
  IOrderCombo,
  IAtomizerSnapshot,
  IGuestInfo,
  IPaymentDetails,
  IPaymentSnapshot,
  IShippingAddressSnapshot,
  IShippingSnapshot,
  OrderDoc,
} from './order.interface';
import type { IDeliveryPartnerSnapshot } from '../deliveryPartner/deliveryPartner.interface';

/**
 * Immutable snapshot of the ATOMIZER (bottle) chosen for a line.
 *
 * Stored as a snapshot, not a reference, for the same reason
 * `productSnapshot` is: an admin editing an atomizer's price later must
 * not rewrite what an already-placed order cost. `additionalPrice` here
 * is the price that was ACTUALLY CHARGED per bottle.
 */
const AtomizerSnapshotSchema = new Schema<IAtomizerSnapshot>(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, default: '', trim: true },
    image: { type: String, default: '', trim: true },
    /** The atomizer's own size string as stored, e.g. "10" or "10ml". */
    size: { type: String, default: '', trim: true },
    /** The per-bottle add-on that was charged, in ৳. */
    additionalPrice: { type: Number, required: true, min: 0 },
    /**
     * The name the customer gave this bottle, e.g. "Rahim's Hawas".
     *
     * OPTIONAL free text, and it belongs to the ORDER — not to the
     * `Atomizer` document. Two customers can buy the same bottle and name
     * theirs differently, so this can never live on the catalogue.
     */
    nickname: { type: String, default: '', trim: true, maxlength: 60 },
  },
  { _id: false }
);

const OrderItemSchema = new Schema<IOrderItem>(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    size: {
      type: String,
      required: true,
      enum: ['3ml', '5ml', '10ml', '15ml', '30ml'],
    },
    /** How many bottles of this size the customer bought. */
    quantity: { type: Number, required: true, min: 1 },
    /** TOTAL millilitres dispensed on this line = sizeInMl(size) × quantity. */
    millilitres: { type: Number, required: true, min: 1 },
    /**
     * Price of ONE bottle (per decant unit).
     *
     * Renamed from `unitPricePerMl` — the old name was a lie: the stored
     * value is the per-BOTTLE price, not a per-millilitre rate.
     *
     * It INCLUDES the atomizer's add-on: the customer pays the
     * fragrance variant price PLUS the price of the bottle the line
     * ships in. The split is preserved in `atomizer.additionalPrice`.
     */
    unitPrice: { type: Number, required: true, min: 0 },
    totalPrice: { type: Number, required: true, min: 0 },
    productSnapshot: {
      name: { type: String, required: true, trim: true },
      slug: { type: String, required: true, trim: true },
      image: {
        url: { type: String, default: '' },
        fileId: { type: String, default: '' },
      },
    },
    /**
     * The bottle chosen for this line.
     *
     * Required for online orders. It is optional on the schema only so
     * an order placed BEFORE this feature existed still validates — the
     * order pipeline rejects a NEW line without one.
     */
    atomizer: { type: AtomizerSnapshotSchema, default: undefined },
    /**
     * Which batches this line drew stock from, and how much from each.
     *
     * Persisted so a cancellation can restore the EXACT batches that were
     * debited. Without it, a multi-batch order would be reversed into an
     * arbitrary batch of the same product.
     */
    stockAllocations: [
      {
        batch: { type: Schema.Types.ObjectId, ref: 'InventoryBatch', required: true },
        millilitres: { type: Number, required: true, min: 1 },
        _id: false,
      },
    ],
  },
  { _id: false }
);

const OrderComboSchema = new Schema<IOrderCombo>(
  {
    combo: { type: Schema.Types.ObjectId, ref: 'Combo', required: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 },
    totalPrice: { type: Number, required: true, min: 0 },
    components: [
      {
        product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
        size: {
          type: String,
          required: true,
          enum: ['3ml', '5ml', '10ml', '15ml', '30ml'],
        },
        ml: { type: Number, required: true, min: 1 },
        /** Which batches this component drew stock from. */
        stockAllocations: [
          {
            batch: {
              type: Schema.Types.ObjectId,
              ref: 'InventoryBatch',
              required: true,
            },
            millilitres: { type: Number, required: true, min: 1 },
            _id: false,
          },
        ],
        _id: false,
      },
    ],
  },
  { _id: false }
);

const ShippingAddressSchema = new Schema<IShippingAddressSnapshot>(
  {
    label: { type: String, trim: true, default: 'Home' },
    district: { type: String, required: true, trim: true },
    area: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
  },
  { _id: false }
);

/**
 * Immutable snapshot of the SHIPPING OPTION the customer chose.
 *
 * A snapshot, not a reference, for the same reason `productSnapshot` and
 * `atomizer` are: an admin renaming or re-pricing a shipping option
 * later must not rewrite the terms of an order that has already been
 * placed. `price` here is the charge that was ACTUALLY applied.
 *
 * Optional on the schema so an order placed BEFORE shipping options
 * became admin-managed still validates.
 */
const ShippingSnapshotSchema = new Schema<IShippingSnapshot>(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    /** The charge that was applied, in ৳. */
    price: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

/**
 * Immutable snapshot of the DELIVERY PARTNER — the courier that carries
 * this parcel.
 *
 * Frozen for the same reason as `shippingSnapshot`: the order must
 * record who actually carried it, even if the static partner list in
 * the code changes later. Optional on the schema so an order placed
 * BEFORE delivery partners existed still validates.
 */
const DeliveryPartnerSnapshotSchema = new Schema<IDeliveryPartnerSnapshot>(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    tagline: { type: String, default: '', trim: true },
    isRecommended: { type: Boolean, default: false },
  },
  { _id: false }
);

/**
 * Immutable snapshot of the details a GUEST entered at checkout.
 *
 * This is deliberately a snapshot rather than a live read of the guest
 * `User` row: the order must record exactly what the shopper typed, even
 * if the guest user record is later edited, merged, or deactivated by an
 * admin. It follows the same precedent as `productSnapshot` and
 * `shippingAddress` — both freeze order-time state.
 *
 * `phone` is REQUIRED — it is the only guaranteed way to reach a guest
 * for delivery, and it is the key used to find (not automatically merge)
 * their guest user record later.
 */
const GuestInfoSchema = new Schema<IGuestInfo>(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true, default: null },
    label: { type: String, trim: true, default: 'Home' },
    district: { type: String, required: true, trim: true },
    area: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
  },
  { _id: false }
);

/**
 * Payment evidence captured at checkout — the mobile the money was sent
 * FROM and the TrxID.
 *
 * Modelled as a real subdocument (not an inline object literal) so the
 * field stays genuinely ABSENT when the customer supplied nothing. An
 * inline literal gets auto-materialised by Mongoose into an empty `{}`,
 * which would make "no transaction details" indistinguishable from
 * "transaction details with blank fields" downstream.
 */
const PaymentDetailsSchema = new Schema<IPaymentDetails>(
  {
    senderMobile: { type: String, trim: true, maxlength: 20 },
    transactionId: { type: String, trim: true, maxlength: 120 },
  },
  { _id: false }
);

/**
 * Immutable snapshot of the payment configuration at order-creation time.
 *
 * Frozen at creation so that a later edit to the admin's PaymentMethod
 * config can never rewrite the terms of an existing order.
 */
const PaymentSnapshotSchema = new Schema<IPaymentSnapshot>(
  {
    methodName: { type: String, default: '', trim: true },
    methodType: { type: String, default: '', trim: true },
    advanceRequired: { type: Boolean, default: false },
    advancePercent: { type: Number, default: 0, min: 0, max: 100 },
    advanceAmount: { type: Number, default: 0, min: 0 },
    remainingOnDelivery: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, default: 0, min: 0 },
    accountNumber: { type: String, default: '', trim: true },
    accountName: { type: String, default: '', trim: true },
    instructions: { type: [String], default: [] },
    /**
     * TRUE when the WHOLE amount is due up front — the "Pay Full Amount"
     * option. It is what separates a 0% "pay in full" option from "no
     * advance at all", which read identically otherwise.
     */
    payFullAmount: { type: Boolean, default: false },
    /** Which advance option the customer chose. Null on legacy orders. */
    advanceOptionId: { type: String, default: null },
    /** The option's label at order time. */
    advanceOptionName: { type: String, default: '', trim: true },
    /** The option's description at order time. */
    advanceOptionDescription: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const OrderSchema = new Schema<OrderDoc>(
  {
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    invoiceNumber: { type: String, default: null, trim: true },

    /**
     * The customer account this order belongs to.
     *
     * OPTIONAL: a guest order still gets a real `User` row (with
     * `isGuest: true` and no password) so guests are searchable in the
     * Admin Customers module — but the field is optional so an order can
     * be recorded even if that guest user row is later removed.
     *
     * For guest orders the authoritative copy of the buyer's details is
     * `guestInfo` (an immutable snapshot), NOT this reference.
     */
    customer: { type: Schema.Types.ObjectId, ref: 'User', index: true },

    /**
     * Immutable snapshot of the guest buyer's details — present on guest
     * orders, absent on registered-customer and manual orders.
     */
    guestInfo: { type: GuestInfoSchema, default: undefined },

    orderSource: {
      type: String,
      enum: ['online', 'manual'],
      required: true,
      index: true,
    },

    items: { type: [OrderItemSchema], default: [] },
    combos: { type: [OrderComboSchema], default: [] },

    subtotal: { type: Number, required: true, min: 0 },
    discount: { type: Number, required: true, min: 0, default: 0 },
    couponCode: { type: String, default: null, trim: true, uppercase: true },
    couponRef: { type: Schema.Types.ObjectId, ref: 'Coupon', default: null },

    shippingCharge: { type: Number, required: true, min: 0, default: 0 },
    /**
     * The delivery zone this order was QUOTED and charged on.
     *
     * Frozen alongside `shippingCharge` so the charge can always be
     * explained: given the zone, the shipping figure is reproducible, and
     * the customer can be shown the same rate they were quoted at
     * checkout — even if the admin later changes the zone prices.
     *
     * `inside-ctg` = Chattogram city and its suburbs (the cheaper rate).
     * `outside-ctg` = every other district (the standard rate).
     */
    shippingZone: {
      type: String,
      enum: ['inside-ctg', 'outside-ctg'],
      default: 'outside-ctg',
    },
    /**
     * The shipping option this order was priced on, frozen at creation.
     *
     * Present on every order placed since shipping options became
     * admin-managed. Absent on older orders, which keep the legacy
     * `shippingZone` + `shippingCharge` pair — so a historical invoice
     * still renders, it just shows the zone name instead of an option
     * name.
     */
    shippingSnapshot: { type: ShippingSnapshotSchema, default: undefined },
    /**
     * The courier this order goes out with, frozen at creation.
     * Optional — orders placed before delivery partners existed have
     * no snapshot and read as "not specified".
     */
    deliveryPartnerSnapshot: {
      type: DeliveryPartnerSnapshotSchema,
      default: undefined,
    },
    total: { type: Number, required: true, min: 0 },
    /** Running sum of all `OrderPayment` records. Updated by the
     *  record-payment endpoint and by the manual flip to `'paid'`. */
    paidAmount: { type: Number, required: true, min: 0, default: 0 },

    paymentMethod: {
      type: Schema.Types.ObjectId,
      ref: 'PaymentMethod',
      default: null,
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'pending_verification', 'paid', 'refunded', 'failed'],
      default: 'unpaid',
      index: true,
    },
    orderStatus: {
      type: String,
      enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'returned'],
      default: 'pending',
      index: true,
    },

    /**
     * WHEN the order reached each status.
     *
     * A FIXED FIELD PER STATUS (rather than a `statusHistory` array) so
     * the storefront can read the time for a given step with one
     * predictable key — `confirmedAt` is always "when it was confirmed",
     * never "the third entry of an array whose shape depends on how
     * many times the order bounced around".
     *
     * `placedAt` is the "pending" step's time — written at creation,
     * because "pending" is not a transition anybody performs; it is
     * simply where every order starts.
     *
     * The remaining fields are stamped in the SAME `findOneAndUpdate`
     * that moves `orderStatus`, so the status and its time can never
     * disagree: there is no instant where an order says "shipped" but
     * records no time.
     */
    placedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    processingAt: { type: Date, default: null },
    shippedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    returnedAt: { type: Date, default: null },

    shippingAddress: { type: ShippingAddressSchema, required: true },
    notes: { type: String, default: '', trim: true, maxlength: 1000 },

    /**
     * Payment evidence supplied by the customer at checkout — the mobile
     * the money was sent FROM and the TrxID.
     *
     * The storefront has always collected these two fields, but they were
     * never sent to the backend, so the admin had to ask every customer
     * for them again over the phone. Storing them makes manual payment
     * verification possible from the order detail alone.
     */
    paymentDetails: { type: PaymentDetailsSchema, default: undefined },

    /**
     * Frozen copy of the payment configuration used at checkout.
     *
     * Authoritative for the confirmation email, the admin order detail
     * dialog, and payment verification — so a later change to the
     * store-wide advance rule never rewrites an existing order's terms.
     */
    paymentSnapshot: { type: PaymentSnapshotSchema, default: undefined },

    /**
     * A per-order advance percentage, set by an admin to deviate from
     * the store-wide rule for THIS order only.
     *
     * `null` (the default) means "no override — use the global rule".
     * `0` means the admin explicitly waived the advance for this order.
     *
     * The override lives OUTSIDE the snapshot on purpose: the snapshot is
     * the frozen record of what the customer agreed to, so an admin
     * adjustment is recorded as a separate, visible fact rather than
     * silently rewriting history.
     */
    advancePaymentPercentOverride: {
      type: Number,
      default: null,
      min: 0,
      max: 100,
    },

    /**
     * When the confirmation email was sent.
     *
     * Claimed atomically (`findOneAndUpdate` on `confirmationEmailSentAt:
     * null`) BEFORE the send, so a concurrent or repeated trigger cannot
     * deliver the email twice.
     */
    confirmationEmailSentAt: { type: Date, default: null },

    /**
     * Why the confirmation email was not delivered.
     *
     * THE CLAIM IS RELEASED ON FAILURE.
     *
     * Previously the claim (`confirmationEmailSentAt`) was taken before the
     * send and never given back. That meant a transient provider problem —
     * a daily-quota exhaustion, a network blip, a template error — left
     * the order permanently stamped as "email sent" even though nothing
     * was ever delivered. The customer silently never got their
     * confirmation and no retry was ever possible.
     *
     * Now a failed send CLEARS the claim (see
     * `orderConfirmation.service.ts`) and records the reason here, so the
     * order can be retried later and the admin panel can show that a
     * confirmation is still outstanding.
     */
    confirmationEmailError: { type: String, default: null },

    /**
     * When the new-order notification to the STORE was sent.
     *
     * The customer gets a confirmation; the shop owner gets an "a new
     * order has come in" alert. This is the claim for that alert.
     *
     * `sentAt` is an ATOMIC CLAIM, exactly like `confirmationEmailSentAt`:
     * it is taken BEFORE the email goes out, so a retried request or a
     * concurrent trigger cannot deliver twice. It is RELEASED again if the
     * provider rejects the message, so a transient outage never
     * permanently marks an order as "notified" and never blocks a retry.
     */
    adminNotificationSentAt: { type: Date, default: null },

    /**
     * Why the new-order notification to the store was not delivered.
     *
     * Set when a send fails, and cleared when one succeeds. The admin
     * panel can surface it, and a later retry can start from a clean
     * slate.
     */
    adminNotificationError: { type: String, default: null },

    /**
     * The per-status email delivery state.
     *
     * A fixed pair of fields per NOTIFIED status: `sentAt` is when the
     * email went out, `error` is why it did not.
     *
     * `sentAt` is an ATOMIC CLAIM. It is taken before the email goes
     * out, so a retried request or a concurrent trigger cannot deliver
     * twice — and it is RELEASED again if the provider rejects the
     * message, so a transient outage (quota exhaustion, a network
     * blip) never permanently marks an order as "notified" and never
     * blocks a retry.
     *
     * Only statuses that actually notify the customer have an entry
     * here. `returned` is deliberately absent: a return is a
     * post-delivery event the customer initiates, and the shop only
     * notifies on dispatch and on cancellation.
     *
     * The nested sub-documents use `{ _id: false }` so
     * `statusEmails.shipped.sentAt` is a real dotted path in MongoDB
     * and can be used as an atomic claim filter.
     */
    statusEmails: {
      type: new Schema(
        {
          shipped: {
            type: new Schema(
              {
                sentAt: { type: Date, default: null },
                error: { type: String, default: null },
              },
              { _id: false }
            ),
            default: () => ({ sentAt: null, error: null }),
          },
          cancelled: {
            type: new Schema(
              {
                sentAt: { type: Date, default: null },
                error: { type: String, default: null },
              },
              { _id: false }
            ),
            default: () => ({ sentAt: null, error: null }),
          },
        },
        { _id: false }
      ),
      default: () => ({
        shipped: { sentAt: null, error: null },
        cancelled: { sentAt: null, error: null },
      }),
    },

    /** Set true the first time inventory is reversed for this order. */
    inventoryReversed: { type: Boolean, default: false },

    /**
     * Set true the first time this order's COUPON is released.
     *
     * A coupon's use is consumed when the order is placed, but a
     * cancelled or returned order never completed — so the use is given
     * back. Without this, a `usageLimit: 1` coupon was burned by a dead
     * order and the next customer was told "Coupon limit reached" even
     * though nobody had ever received a discount.
     *
     * Claimed ATOMICALLY (like `inventoryReversed`) so two concurrent
     * cancel requests cannot both give the use back.
     */
    couponReleased: { type: Boolean, default: false },

    /**
     * Client-supplied idempotency key (the `Idempotency-Key` header).
     *
     * A retried create-order request carries the same key and returns the
     * ORIGINAL order instead of creating a second one and deducting stock
     * twice. Mobile clients retry on flaky networks, so this is the most
     * likely double-deduction path in production.
     *
     * NOTE: deliberately NO `default: null`. A MongoDB `sparse` index only
     * skips documents where the field is ABSENT — it does not skip documents
     * where the field is explicitly `null`. Defaulting to `null` would store
     * `null` on every order and the unique index would then reject the
     * second order ever created (E11000 duplicate key on
     * `idempotencyKey: null`). Leaving the field undefined when no key is
     * supplied is what makes the sparse index behave as intended.
     */
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      index: { unique: true, sparse: true },
    },

    /**
     * Who created the order — an admin for manual orders, the customer for
     * online orders.
     *
     * OPTIONAL: a guest order has no authenticated actor, so this stays
     * absent. It is deliberately NEVER populated with an admin id to paper
     * over that — a guest order must not look like an admin created it.
     */
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },

    /**
     * High-entropy public token for guest order tracking.
     *
     * The human-readable `orderNumber` (FS-2026-000001) is SEQUENTIAL and
     * therefore guessable — using it as the capability for the public
     * order-lookup endpoint would let anyone enumerate every order in the
     * shop. This token is 32 hex chars from `crypto.randomBytes(16)` and
     * is the only value that may be used for anonymous order lookup.
     *
     * Sparse: only guest orders need one, so registered orders (which are
     * fetched through the authenticated `/users/me/orders` route) leave it
     * absent.
     */
    publicToken: {
      type: String,
      trim: true,
      lowercase: true,
      index: { unique: true, sparse: true },
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = (ret._id as { toString(): string } | undefined)?.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = (ret._id as { toString(): string } | undefined)?.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

OrderSchema.index({ customer: 1, createdAt: -1 });

/**
 * The guest claim looks orders up by the email in the guest snapshot.
 *
 * Without this index the transfer would be a collection scan. It is
 * sparse — a registered-customer order has no `guestInfo`, and those
 * orders are never part of a claim.
 */
OrderSchema.index({ 'guestInfo.email': 1 });

/**
 * Auto-mint an order number AND invoice number before validation when
 * the caller hasn't supplied them. Both counters are year-stamped and
 * atomic — see `_shared/orderNumber.ts`.
 */
OrderSchema.pre('validate', async function () {
  if (!this.orderNumber) {
    this.orderNumber = await generateOrderNumber();
  }
  if (!this.invoiceNumber) {
    this.invoiceNumber = await generateInvoiceNumber();
  }
});

export const Order: Model<OrderDoc> =
  (mongoose.models.Order as Model<OrderDoc>) ||
  mongoose.model<OrderDoc>('Order', OrderSchema);

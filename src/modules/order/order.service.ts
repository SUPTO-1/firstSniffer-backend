import { ApiError } from '../../utils/ApiError';
import { Order } from './order.model';
import { OrderReview } from './orderReview.model';
import { OrderPayment } from './orderPayment.model';
import type { PublicOrderReview } from './orderReview.interface';
import type { PublicOrderPayment } from './orderPayment.interface';
import { Combo } from '../combo/combo.model';
import { Coupon } from '../coupon/coupon.model';
import {
  evaluateCoupon,
  releaseCoupon,
  reserveCoupon,
} from '../coupon/coupon.service';
import { Product } from '../product/product.model';
import { Atomizer } from '../atomizer/atomizer.model';
import { findCompatibleAtomizerSize } from '../atomizer/atomizerCompatibility';
import type { IAtomizerSize } from '../atomizer/atomizer.interface';
import { Settings } from '../settings/settings.model';
import { ShippingOption } from '../shippingOption/shippingOption.model';
import {
  ensureDefaultShippingOptions,
  isPickupShippingOption,
} from '../shippingOption/shippingOption.service';
import { AdvanceOption } from '../advanceOption/advanceOption.model';
import { getFirstActiveAdvanceOption } from '../advanceOption/advanceOption.service';
import type { PublicAdvanceOption } from '../advanceOption/advanceOption.interface';
import { resolveDeliveryPartner } from '../deliveryPartner/deliveryPartner.service';
import type { IDeliveryPartnerSnapshot } from '../deliveryPartner/deliveryPartner.interface';
import { User } from '../user/user.model';
import { PaymentMethod } from '../paymentMethod/paymentMethod.model';
import {
  consumeFifo,
  getProductStockForProducts,
  restoreAllocations,
  rollbackConsumption,
} from '../inventory/inventoryBatch.service';
import type { StockAllocation } from '../inventory/inventoryBatch.interface';
import {
  buildMongooseQuery,
  executePagedQuery,
  type PagedResult,
} from '../../utils/queryBuilder';
import {
  ORDER_QUERY_CONFIG,
  ORDER_STATUS_TRANSITIONS,
  type IOrder,
  type IGuestInfo,
  type IPaymentSnapshot,
  type IShippingSnapshot,
  type OrderDoc,
  type OrderStatus,
  type PaymentStatus,
  type PublicOrder,
  type PublicOrderCombo,
  type PublicOrderItem,
} from './order.interface';
import type {
  IOrderReview,
  OrderReviewDoc,
} from './orderReview.interface';
import type {
  IOrderPayment,
  OrderPaymentDoc,
} from './orderPayment.interface';
import type { ShippingZoneId, ProductSize } from '../_shared/validation';
import { sizeInMl } from '../_shared/validation';
import { generatePublicToken } from '../_shared/publicToken';
import { findOrCreateGuestUser } from './guest.service';
import { pickWritable } from '../_shared/pickWritable';
import type { IAddress, PublicUser } from '../user/user.interface';

const WRITABLE_ORDER_KEYS = [
  'shippingAddress',
  'notes',
  'paymentMethod',
  'advancePaymentPercentOverride',
] as const;

/* ------------------------------------------------------------------
 *  Mapping helpers
 * ------------------------------------------------------------------ */

function mapItem(doc: OrderDoc['items'][number]): PublicOrderItem {
  return {
    product: {
      id: String((doc.product as unknown as { toString(): string }).toString()),
      name: doc.productSnapshot?.name ?? '',
      slug: doc.productSnapshot?.slug ?? '',
      image: doc.productSnapshot?.image,
    },
    size: doc.size,
    quantity: doc.quantity ?? 1,
    millilitres: doc.millilitres,
    unitPrice: doc.unitPrice,
    totalPrice: doc.totalPrice,
    /**
     * The bottle the customer chose, and what it was charged at. Present
     * on every line created after the atomizer requirement landed; absent
     * on older orders, hence the optional.
     */
    ...(doc.atomizer
      ? {
          atomizer: {
            id: String((doc.atomizer.id as unknown as { toString(): string }).toString()),
            name: doc.atomizer.name,
            slug: doc.atomizer.slug,
            image: doc.atomizer.image,
            size: doc.atomizer.size,
            additionalPrice: doc.atomizer.additionalPrice,
            /* The name the customer gave their bottle, if any. Absent on
             * orders placed before the field existed. */
            ...(doc.atomizer.nickname ? { nickname: doc.atomizer.nickname } : {}),
          },
        }
      : {}),
    stockAllocations: (doc.stockAllocations ?? []).map((a) => ({
      batch: String((a.batch as unknown as { toString(): string }).toString()),
      millilitres: a.millilitres,
    })),
  };
}

function mapCombo(doc: OrderDoc['combos'][number]): PublicOrderCombo {
  return {
    combo: {
      id: String((doc.combo as unknown as { toString(): string }).toString()),
      name: doc.name,
      slug: doc.slug,
    },
    quantity: doc.quantity,
    unitPrice: doc.unitPrice,
    totalPrice: doc.totalPrice,
    components: doc.components.map((c) => ({
      product: String((c.product as unknown as { toString(): string }).toString()),
      size: c.size,
      ml: c.ml,
      stockAllocations: (c.stockAllocations ?? []).map((a) => ({
        batch: String((a.batch as unknown as { toString(): string }).toString()),
        millilitres: a.millilitres,
      })),
    })),
  };
}

export async function toPublicOrder(doc: OrderDoc | null): Promise<PublicOrder> {
  if (!doc) throw ApiError.notFound('Order not found');

  const customer = doc.customer
    ? await User.findById(doc.customer)
        .select('name phone email role isGuest addresses isActive')
        .lean()
        .exec()
    : null;
  const createdBy = doc.createdBy
    ? await User.findById(doc.createdBy)
        .select('name')
        .lean()
        .exec()
    : null;
  const paymentMethod = doc.paymentMethod
    ? await (async (): Promise<PublicOrder['paymentMethod']> => {
        try {
          const mod = await import('../paymentMethod/paymentMethod.service');
          return await mod.getPaymentMethodById(String(doc.paymentMethod));
        } catch {
          return null;
        }
      })()
    : null;

  /**
   * Fallback customer — used when the order has no customer account at
   * all (a guest order whose guest user row was removed).
   *
   * For a GUEST order we synthesise the public customer from the order's
   * own `guestInfo` snapshot so the storefront receipt and the admin order
   * detail dialog still show a name and phone. The snapshot is the
   * authoritative record; the `User` row is only a convenience for
   * searching and metrics.
   */
  const fallbackCustomer: PublicUser = {
    id: String(doc.customer ?? ''),
    name: doc.guestInfo?.name ?? '',
    phone: doc.guestInfo?.phone ?? null,
    email: doc.guestInfo?.email ?? null,
    role: 'customer',
    isGuest: Boolean(doc.guestInfo),
    addresses: [],
    isActive: true,
    emailVerified: true,
  };

  const publicCustomer: PublicUser = customer
    ? {
        id: String(customer._id),
        name: (customer as { name?: string }).name ?? '',
        phone: (customer as { phone?: string | null }).phone ?? null,
        email: (customer as { email?: string | null }).email ?? null,
        role: 'customer',
        isGuest: Boolean((customer as { isGuest?: boolean }).isGuest),
        addresses: ((customer as { addresses?: IAddress[] }).addresses ?? []),
        isActive: (customer as { isActive?: boolean }).isActive !== false,
        emailVerified:
          (customer as { emailVerified?: boolean }).emailVerified !== false,
      }
    : fallbackCustomer;

  return {
    id: String(doc._id),
    orderNumber: doc.orderNumber,
    invoiceNumber: doc.invoiceNumber ?? undefined,
    customer: publicCustomer,
    guestInfo: doc.guestInfo ?? null,
    isGuestOrder: Boolean(doc.guestInfo),
    publicToken: doc.publicToken ?? null,
    orderSource: doc.orderSource,
    items: doc.items.map(mapItem),
    combos: doc.combos.map(mapCombo),
    subtotal: doc.subtotal,
    discount: doc.discount,
    couponCode: doc.couponCode ?? null,
    shippingCharge: doc.shippingCharge,
    shippingZone: doc.shippingZone ?? 'outside-ctg',
    /**
     * The frozen shipping option. Absent on orders placed before
     * shipping options became admin-managed — those read the legacy
     * `shippingZone` instead.
     */
    shippingSnapshot: doc.shippingSnapshot ?? null,
    /**
     * The courier that carries this parcel. Absent on orders placed
     * before delivery partners existed — those read as "not specified".
     */
    deliveryPartnerSnapshot: doc.deliveryPartnerSnapshot ?? null,
    total: doc.total,
    paidAmount: doc.paidAmount ?? 0,
    paymentMethod: paymentMethod ?? null,
    paymentStatus: doc.paymentStatus,
    orderStatus: doc.orderStatus,
    shippingAddress: doc.shippingAddress,
    notes: doc.notes,
    paymentDetails: doc.paymentDetails
      ? {
          senderMobile: doc.paymentDetails.senderMobile,
          transactionId: doc.paymentDetails.transactionId,
        }
      : null,
    /**
     * The frozen payment terms. Consumers (admin dialog, storefront
     * receipt, the confirmation email) read THIS — never the live
     * payment config — so a later config edit cannot rewrite an
     * existing order.
     */
    paymentSnapshot: doc.paymentSnapshot
      ? {
          methodName: doc.paymentSnapshot.methodName ?? '',
          methodType: doc.paymentSnapshot.methodType ?? '',
          advanceRequired: doc.paymentSnapshot.advanceRequired === true,
          advancePercent: doc.paymentSnapshot.advancePercent ?? 0,
          advanceAmount: doc.paymentSnapshot.advanceAmount ?? 0,
          remainingOnDelivery: doc.paymentSnapshot.remainingOnDelivery ?? 0,
          totalAmount: doc.paymentSnapshot.totalAmount ?? doc.total,
          accountNumber: doc.paymentSnapshot.accountNumber ?? '',
          accountName: doc.paymentSnapshot.accountName ?? '',
          instructions: doc.paymentSnapshot.instructions ?? [],
          /**
           * The advance-option fields are PROJECTED HERE, field by field,
           * like everything else in this object.
           *
           * A field that is stored but not projected is dropped from
           * EVERY response — the order list, the order detail, and the
           * public track response — so the storefront would render "0%"
           * for a "Pay Full Amount" order. If a new snapshot field is
           * added, it must be added here too.
           */
          payFullAmount: doc.paymentSnapshot.payFullAmount === true,
          advanceOptionId: doc.paymentSnapshot.advanceOptionId ?? null,
          advanceOptionName: doc.paymentSnapshot.advanceOptionName ?? '',
          advanceOptionDescription:
            doc.paymentSnapshot.advanceOptionDescription ?? '',
        }
      : null,
    /**
     * The admin's per-order advance deviation, if any. Admin-only — the
     * order detail dialog shows it as a "custom advance" badge so a
     * per-order waiver is never mistaken for the store-wide rule.
     */
    advancePaymentPercentOverride: doc.advancePaymentPercentOverride ?? null,
    inventoryReversed: doc.inventoryReversed,
    /**
     * Confirmation-email delivery state. The admin panel uses this to
     * show whether the customer actually received their confirmation and
     * to offer a resend when the send failed.
     */
    confirmationEmailSentAt: doc.confirmationEmailSentAt ?? null,
    confirmationEmailError: doc.confirmationEmailError ?? null,
    /**
     * New-order-notification delivery state — the alert the STORE gets
     * when a customer places an order. Admin-only, so the dashboard can
     * show that the shop's own alert is still outstanding.
     */
    adminNotificationSentAt: doc.adminNotificationSentAt ?? null,
    adminNotificationError: doc.adminNotificationError ?? null,
    /**
     * The per-status email delivery state — admin-only, for the order
     * detail dialog. The storefront never shows this.
     */
    statusEmails: doc.statusEmails
      ? {
          shipped: {
            sentAt: doc.statusEmails.shipped?.sentAt?.toISOString?.() ?? null,
            error: doc.statusEmails.shipped?.error ?? null,
          },
          cancelled: {
            sentAt: doc.statusEmails.cancelled?.sentAt?.toISOString?.() ?? null,
            error: doc.statusEmails.cancelled?.error ?? null,
          },
        }
      : null,
    /**
     * The per-status timestamps. `placedAt` falls back to `createdAt`
     * for orders created before the field existed, so the first
     * timeline step is never blank for a legacy order.
     */
    statusTimestamps: {
      placedAt: (doc.placedAt ?? doc.createdAt)?.toISOString?.() ?? null,
      confirmedAt: doc.confirmedAt?.toISOString?.() ?? null,
      processingAt: doc.processingAt?.toISOString?.() ?? null,
      shippedAt: doc.shippedAt?.toISOString?.() ?? null,
      deliveredAt: doc.deliveredAt?.toISOString?.() ?? null,
      cancelledAt: doc.cancelledAt?.toISOString?.() ?? null,
      returnedAt: doc.returnedAt?.toISOString?.() ?? null,
    },
    /**
     * The authenticated actor that created the order. A guest order has
     * NO actor — we report it as such rather than borrowing an admin id,
     * which would misrepresent who placed the order.
     */
    createdBy: createdBy
      ? { id: String(createdBy._id), name: (createdBy as { name?: string }).name ?? '' }
      : doc.createdBy
        ? { id: String(doc.createdBy), name: '' }
        : { id: '', name: 'Guest checkout' },
    createdAt: doc.createdAt?.toISOString?.(),
    updatedAt: doc.updatedAt?.toISOString?.(),
  };
}

/* ------------------------------------------------------------------
 *  Listing
 * ------------------------------------------------------------------ */

export async function listOrders(
  queryStr: Record<string, unknown>
): Promise<PagedResult<PublicOrder>> {
  const built = buildMongooseQuery<IOrder>(queryStr, ORDER_QUERY_CONFIG);
  const [rows, total] = await Promise.all([
    Order.find(built.filter)
      .sort(built.sort)
      .skip(built.skip)
      .limit(built.limit)
      .populate('customer', 'name phone email role')
      .populate('paymentMethod')
      .lean()
      .exec(),
    Order.countDocuments(built.filter).exec(),
  ]);
  const results = await Promise.all(
    (rows as unknown as OrderDoc[]).map((r) => toPublicOrder(r))
  );
  return {
    results,
    page: built.page,
    limit: built.limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / built.limit),
  };
}

export async function getOrderById(id: string): Promise<PublicOrder> {
  const doc = (await Order.findById(id)
    .populate('customer', 'name phone email role')
    .populate('paymentMethod')
    .lean()
    .exec()) as OrderDoc | null;
  return toPublicOrder(doc);
}

/**
 * Public lookup by human-readable order number (e.g. `FS-2026-000001`).
 *
 * NOTE: this is a WEAKER capability than the token lookup — the order
 * number is sequential and therefore guessable. The public controller
 * refuses to serve orders that have a `publicToken`; this function is the
 * raw lookup underneath it.
 */
export async function getOrderByNumber(orderNumber: string): Promise<PublicOrder> {
  const trimmed = orderNumber.trim();
  if (!trimmed) throw ApiError.badRequest('Order number is required');
  const doc = (await Order.findOne({ orderNumber: trimmed })
    .populate('customer', 'name phone email role')
    .populate('paymentMethod')
    .lean()
    .exec()) as OrderDoc | null;
  return toPublicOrder(doc);
}

/**
 * Public lookup by secure token — the SAFE anonymous capability.
 *
 * The token is 128 bits of entropy from `crypto.randomBytes(16)`, so it
 * cannot be guessed or enumerated. The storefront order-confirmation
 * page uses this route.
 */
export async function getOrderByToken(token: string): Promise<PublicOrder> {
  const trimmed = String(token ?? '').trim().toLowerCase();
  if (!trimmed) throw ApiError.badRequest('Tracking token is required');
  const doc = (await Order.findOne({ publicToken: trimmed })
    .populate('customer', 'name phone email role')
    .populate('paymentMethod')
    .lean()
    .exec()) as OrderDoc | null;
  if (!doc) throw ApiError.notFound('Order not found');
  return toPublicOrder(doc);
}

/** Raw document lookup by secure token — used by the public invoice route. */
export async function getOrderDocByToken(token: string): Promise<OrderDoc> {
  const trimmed = String(token ?? '').trim().toLowerCase();
  if (!trimmed) throw ApiError.badRequest('Tracking token is required');
  const doc = (await Order.findOne({ publicToken: trimmed })
    .populate('customer', 'name phone email role isGuest')
    .populate('paymentMethod')
    .lean()
    .exec()) as OrderDoc | null;
  if (!doc) throw ApiError.notFound('Order not found');
  return doc;
}

/* ------------------------------------------------------------------
 *  Calculate — pure function, no DB writes.
 * ------------------------------------------------------------------ */

export interface CalculateInput {
  items: {
    product: string;
    size: ProductSize;
    quantity: number;
    /** The id of the bottle this line ships in. */
    atomizer?: string;
    /**
     * The name the customer gave their bottle, e.g. "Rahim's Hawas".
     *
     * OPTIONAL free text typed by the customer at checkout. It is stored
     * on the ORDER line, never on the Atomizer catalogue — there is no
     * list of nicknames to pick from.
     */
    atomizerNickname?: string;
  }[];
  combos?: { combo: string; quantity: number }[];
  /**
   * The id of the shipping option the customer chose.
   *
   * ONLY AN ID — never a price. The charge comes from the database.
   *
   * Optional so a legacy caller that only sends `shippingZone` still
   * works: the zone is then mapped to the equivalent option.
   */
  shippingOptionId?: string;
  /**
   * The legacy delivery zone.
   *
   * KEPT so existing orders, the admin's manual order form and the
   * storefront's older payloads keep working. When no `shippingOptionId`
   * is given, the zone selects the matching option.
   */
  shippingZone?: ShippingZoneId;
  /**
   * The id of the delivery partner (courier) the customer chose.
   *
   * ONLY AN ID — never a name. The name is resolved from the static
   * partner list in the code, so a tampered request cannot make the
   * order claim it went by a courier the store does not use.
   *
   * Optional so an admin entering an order by hand, or an older
   * storefront payload, still works: the recommended partner is then
   * recorded.
   */
  deliveryPartnerId?: string;
  couponCode?: string;
}

export interface CalculateOutput {
  subtotal: number;
  discount: number;
  shippingCharge: number;
  total: number;
  freeShippingApplied: boolean;
  /**
   * The shipping option this order was priced on. Carried out of the
   * calculator so the order-creation path can FREEZE it onto the order
   * as a snapshot — an admin re-pricing the option later must not
   * rewrite an existing order.
   */
  shippingOption: IShippingSnapshot;
  /**
   * The courier this order goes out with, resolved from the static
   * partner list. Carried out of the calculator so the order-creation
   * path can FREEZE it onto the order as a snapshot — a later change
   * to the list in the code must not rewrite an existing order.
   *
   * `null` for a PICKUP (a shipping option priced at ৳0): the customer
   * collects the parcel themselves, so no courier is involved.
   */
  deliveryPartner: IDeliveryPartnerSnapshot | null;
  items: (PublicOrderItem & { availableMl: number; inStock: boolean })[];
  combos: (PublicOrderCombo & { inStock: boolean })[];
  coupon?: {
    code: string;
    discount: number;
    applied: boolean;
    reason?: string;
    /** The coupon's id, so order creation can reserve it atomically. */
    couponId?: string;
  };
}

/**
 * Resolves the shipping option for an order, and the charge that goes
 * with it.
 *
 * WHY THE PRICE COMES FROM HERE
 *
 * The client sends an option ID and nothing else. The price is read
 * from the `ShippingOption` document, so a tampered request cannot
 * invent a cheaper delivery. There is deliberately no price field in
 * the request schema for a client to fill in.
 *
 * WHY THE LEGACY ZONE STILL WORKS
 *
 * The store shipped with two hardcoded zones and the admin's manual
 * order form, the storefront's older payloads and a pile of existing
 * tests all speak `shippingZone`. Rather than break them, a zone is
 * mapped to the equivalent managed option. Once the storefront sends
 * `shippingOptionId`, the zone is only a fallback.
 *
 * WHY AN INACTIVE OPTION IS REJECTED
 *
 * Deactivating an option must take effect immediately, including for a
 * customer who had it selected in a stale page. Rejecting is the honest
 * behaviour: the checkout shows an error and the customer picks again.
 */
async function resolveShippingOption(
  shippingOptionId?: string,
  shippingZone?: ShippingZoneId
): Promise<IShippingSnapshot> {
  await ensureDefaultShippingOptions();

  if (shippingOptionId) {
    /* The internal seed marker is not a delivery option, so it must not
     * be resolvable by id — it is filtered out here, exactly as it is
     * from every listing. */
    const option = await ShippingOption.findOne({
      _id: shippingOptionId,
      isSeedMarker: { $ne: true },
    });
    if (!option) {
      throw ApiError.badRequest('Choose a delivery option');
    }
    if (!option.isActive) {
      throw ApiError.badRequest('This delivery option is no longer available');
    }
    return {
      id: String(option._id),
      name: option.name,
      description: option.description ?? '',
      price: option.price,
    };
  }

  /**
   * The legacy path: pick the managed option whose name matches the
   * zone. The two seeded defaults carry exactly the old labels, so this
   * resolves for a stock install.
   *
   * If the admin has renamed them, fall back to matching the price, and
   * finally to the first active option — so the store can still take an
   * order rather than failing outright.
   */
  const legacyName =
    shippingZone === 'inside-ctg' ? 'Inside Chattogram' : 'Outside Chattogram';

  const byName = await ShippingOption.findOne({
    name: new RegExp(`^${escapeRegExp(legacyName)}$`, 'i'),
    isActive: true,
  });
  if (byName) {
    return {
      id: String(byName._id),
      name: byName.name,
      description: byName.description ?? '',
      price: byName.price,
    };
  }

  const anyActive = await ShippingOption.findOne({ isActive: true }).sort({
    displayOrder: 1,
    name: 1,
  });
  if (!anyActive) {
    throw ApiError.badRequest(
      'No delivery option is available. Please contact us.'
    );
  }
  return {
    id: String(anyActive._id),
    name: anyActive.name,
    description: anyActive.description ?? '',
    price: anyActive.price,
  };
}

/** Escapes a string for safe use inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function calculateOrder(input: CalculateInput): Promise<CalculateOutput> {
  const settings = await Settings.findById('global').lean().exec();
  const freeThreshold = settings?.freeShippingThreshold ?? 0;

  /**
   * THE SHIPPING CHARGE IS RESOLVED FROM THE DATABASE.
   *
   * The client sends the id of the shipping option it wants; the price
   * that is charged comes from the `ShippingOption` document. A tampered
   * request cannot change what the customer is charged, because there is
   * no price field for it to tamper with.
   *
   * `activeOnly` is the "customers cannot select an inactive option"
   * rule: a deactivated option is rejected outright rather than quietly
   * priced.
   */
  /**
   * BOTH identifiers go in.
   *
   * `shippingOptionId` is the modern one and wins when present. The
   * legacy `shippingZone` is the FALLBACK — it has to be passed through
   * here, otherwise a caller that only sends a zone would silently get
   * the FIRST active option's price instead of the one they asked for.
   */
  const shippingOption = await resolveShippingOption(
    input.shippingOptionId,
    input.shippingZone
  );
  const shippingBase = shippingOption.price;

  /**
   * THE COURIER THIS ORDER GOES OUT WITH.
   *
   * Resolved here — at the same place the shipping option is resolved —
   * so the preview and the created order can never disagree about
   * which partner the customer picked.
   *
   * The partner NEVER affects the price. It is WHO carries the parcel,
   * not WHAT it costs; the charge comes from the shipping option
   * above. Choosing Pathao over CarryBee does not change the total.
   *
   * A PICKUP (a shipping option priced at ৳0) has NO courier — the
   * customer collects the parcel themselves, so no partner is recorded
   * on the order.
   */
  const deliveryPartner = resolveDeliveryPartner(
    input.deliveryPartnerId,
    isPickupShippingOption(shippingOption)
  );

  /* ----- Resolve items ----- */
  const productIds = input.items.map((i) => i.product);
  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds } })
        .select('name slug images variants')
        .lean()
        .exec()
    : [];
  const productById = new Map(products.map((p) => [String(p._id), p]));

  /**
   * Product-level stock. A product has ONE shared ml pool — every selling
   * size draws from it. `sellableMl` is the remaining liquid minus the
   * product's safety buffer.
   */
  const stockByProduct = await getProductStockForProducts(productIds);

  /**
   * The ATOMIZERS (bottles) requested across every line.
   *
   * Loaded in ONE query. The price is read from HERE — never from the
   * request body — so a client cannot invent its own bottle price.
   */
  const atomizerIds = Array.from(
    new Set(
      input.items
        .map((i) => i.atomizer)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );
  const atomizerDocs = atomizerIds.length
    ? await Atomizer.find({ _id: { $in: atomizerIds } })
        .select('name slug image sizes isActive')
        .lean()
        .exec()
    : [];
  const atomizerById = new Map(atomizerDocs.map((a) => [String(a._id), a]));

  const resolvedItems: (PublicOrderItem & {
    availableMl: number;
    inStock: boolean;
  })[] = [];
  let subtotal = 0;

  for (const line of input.items) {
    const product = productById.get(line.product);
    if (!product) {
      throw ApiError.badRequest(`Unknown product: ${line.product}`);
    }
    const variant = product.variants.find((v) => v.size === line.size);
    if (!variant) {
      throw ApiError.badRequest(
        `Product ${product.name} has no ${line.size} variant`
      );
    }
    // A disabled variant is not sellable — the admin turned this size off.
    if (variant.isActive === false) {
      throw ApiError.badRequest(
        `${product.name} (${line.size}) is not available for sale`
      );
    }
    if (variant.price <= 0) {
      throw ApiError.badRequest(`${product.name} (${line.size}) is not sellable`);
    }

    const quantity = Math.max(1, Math.round(Number(line.quantity) || 1));
    // Millilitres are DERIVED from the size — the client cannot ask for an
    // inconsistent amount. One 30ml bottle consumes 30ml of the pool.
    const millilitres = sizeInMl(line.size) * quantity;

    /**
     * THE ATOMIZER.
     *
     * Every line ships in a bottle, so one must be chosen — and it must
     * be a bottle that actually comes in the right size. The storefront
     * already forces this choice; the backend enforces it, because the
     * backend is what decides the price.
     */
    if (!line.atomizer) {
      throw ApiError.badRequest(
        `Choose a bottle for ${product.name} (${line.size}) before checkout`
      );
    }
    const atomizer = atomizerById.get(line.atomizer);
    if (!atomizer) {
      throw ApiError.badRequest('The selected bottle is no longer available');
    }
    if (atomizer.isActive === false) {
      throw ApiError.badRequest('The selected bottle is no longer available');
    }
    const compatibleSize = findCompatibleAtomizerSize(
      atomizer.sizes as IAtomizerSize[],
      line.size
    );
    if (!compatibleSize) {
      throw ApiError.badRequest(
        `${atomizer.name} is not available for ${product.name} (${line.size})`
      );
    }

    /**
     * THE PRICE.
     *
     * The customer pays the fragrance variant price PLUS the bottle's
     * add-on, per bottle. A ৳500 10ml decant in a ৳30 bottle is ৳530;
     * two of them is ৳1,060.
     *
     * The add-on is read from the DATABASE (`compatibleSize`), never
     * from the request — the client sends only an atomizer ID.
     */
    const atomizerAdditionalPrice = Math.max(
      0,
      Number(compatibleSize.additionalPrice) || 0
    );
    const unitPrice = variant.price + atomizerAdditionalPrice;
    const totalPrice = unitPrice * quantity;

    const available = stockByProduct.get(line.product)?.sellableMl ?? 0;
    const inStock = available >= millilitres;
    subtotal += totalPrice;
    resolvedItems.push({
      product: {
        id: line.product,
        name: product.name,
        slug: product.slug,
        image: product.images?.[0],
      },
      size: line.size,
      quantity,
      millilitres,
      unitPrice,
      totalPrice,
      atomizer: {
        id: String(atomizer._id),
        name: atomizer.name,
        slug: atomizer.slug,
        image: atomizer.image ?? '',
        size: compatibleSize.size,
        additionalPrice: atomizerAdditionalPrice,
        /**
         * THE NAME THE CUSTOMER GAVE THEIR BOTTLE.
         *
         * Free text the customer typed ("Rahim's Hawas"), so it comes
         * from the REQUEST — there is no catalogue of nicknames to read
         * it from. It describes this customer's bottle on this order, so
         * it is stored on the order's snapshot and never on the
         * `Atomizer` document.
         *
         * An empty or whitespace-only name is stored as an empty string,
         * which the UI treats as "no nickname".
         */
        nickname: line.atomizerNickname?.trim() ?? '',
      },
      stockAllocations: [],
      availableMl: available,
      inStock,
    });
  }

  /* ----- Resolve combos ----- */
  const resolvedCombos: (PublicOrderCombo & { inStock: boolean })[] = [];
  if (input.combos && input.combos.length) {
    const comboIds = input.combos.map((c) => c.combo);
    const combos = await Combo.find({ _id: { $in: comboIds } })
      .select('name slug comboPrice products isActive')
      .lean()
      .exec();
    const comboById = new Map(combos.map((c) => [String(c._id), c]));

    // Combo components reference products that may not be in `items`, so
    // pull their stock too.
    const comboComponentProductIds = Array.from(
      new Set(
        combos.flatMap((c) =>
          (c.products as Array<{ product: unknown }>).map((p) =>
            String(p.product)
          )
        )
      )
    );
    const comboStock =
      comboComponentProductIds.length > 0
        ? await getProductStockForProducts(comboComponentProductIds)
        : new Map();

    /**
     * The component products THEMSELVES.
     *
     * `productById` above only holds the products that were bought as
     * standalone cart lines. A bundle's components are usually NOT in the
     * cart as separate lines — the customer buys the bundle INSTEAD of the
     * individual bottles. So the variant lookup for a component used to
     * fall through to `undefined`, which marked the whole bundle as
     * out-of-stock even when every component was perfectly sellable.
     *
     * The bundle's components are loaded here so the sellability check
     * below sees the real product and its real variant.
     */
    const missingComponentIds = comboComponentProductIds.filter(
      (id) => !productById.has(id)
    );
    if (missingComponentIds.length > 0) {
      const componentProducts = await Product.find({
        _id: { $in: missingComponentIds },
      })
        .select('name slug images variants')
        .lean()
        .exec();
      for (const p of componentProducts) {
        productById.set(String(p._id), p);
      }
    }

    for (const cl of input.combos) {
      const combo = comboById.get(cl.combo);
      if (!combo) {
        throw ApiError.badRequest(`Unknown combo: ${cl.combo}`);
      }
      if (!combo.isActive) {
        throw ApiError.badRequest(`Combo ${combo.name} is inactive`);
      }
      const totalPrice = combo.comboPrice * cl.quantity;
      subtotal += totalPrice;
      let allInStock = true;
      for (const comp of combo.products) {
        const productId = String(comp.product);
        const product = productById.get(productId) ?? productById.get(productId);
        const variant = product?.variants?.find((v) => v.size === comp.size);
        const available =
          comboStock.get(productId)?.sellableMl ??
          stockByProduct.get(productId)?.sellableMl ??
          0;
        if (
          !product ||
          !variant ||
          variant.isActive === false ||
          available < comp.millilitres * cl.quantity
        ) {
          allInStock = false;
        }
      }
      resolvedCombos.push({
        combo: { id: cl.combo, name: combo.name, slug: combo.slug },
        quantity: cl.quantity,
        unitPrice: combo.comboPrice,
        totalPrice,
        components: combo.products.map((c) => ({
          product: String((c.product as unknown as { toString(): string }).toString()),
          size: c.size,
          ml: c.millilitres,
          stockAllocations: [],
        })),
        inStock: allInStock,
      });
    }
  }

  /* ----- Coupon preview (non-mutating) ----- */
  let discount = 0;
  let coupon: CalculateOutput['coupon'];
  if (input.couponCode) {
    const preview = await previewCoupon(input.couponCode, subtotal);
    if (preview.applied) {
      discount = preview.discount;
    }
    coupon = {
      code: input.couponCode,
      applied: preview.applied,
      discount: preview.discount,
      reason: preview.reason,
      couponId: preview.couponId,
    };
  }

  /* ----- Shipping ----- */
  let shippingCharge = shippingBase;
  let freeShippingApplied = false;
  if (freeThreshold > 0 && subtotal - discount >= freeThreshold) {
    shippingCharge = 0;
    freeShippingApplied = true;
  }

  const total = Math.max(0, subtotal - discount + shippingCharge);

  return {
    subtotal,
    discount,
    shippingCharge,
    total,
    freeShippingApplied,
    shippingOption,
    deliveryPartner,
    items: resolvedItems,
    combos: resolvedCombos,
    coupon,
  };
}

/* ------------------------------------------------------------------
 *  Coupon helpers
 * ------------------------------------------------------------------ */

interface CouponPreview {
  applied: boolean;
  discount: number;
  reason?: string;
  couponId?: string;
}

/**
 * A thin wrapper over the ONE coupon evaluator in `coupon.service.ts`.
 *
 * This function used to be a hand-duplicated copy of the validation
 * logic — byte-identical to the one in `coupon.service.ts`. Two copies
 * of the same rules is two chances to drift, and they DID drift: a
 * third, partial copy inside `createOrder` skipped the reservation
 * instead of rejecting an invalid code, which is how a bogus coupon
 * used to create a full-price order.
 *
 * There is now a single implementation. This wrapper only adapts the
 * shared result to the shape the calculator wants.
 */
async function previewCoupon(
  code: string,
  subtotal: number,
  opts?: { userId?: string | null; guestPhone?: string | null }
): Promise<CouponPreview> {
  const evaluation = await evaluateCoupon(code, subtotal, opts);
  return {
    applied: evaluation.applied,
    discount: evaluation.discount,
    reason: evaluation.reason,
    couponId: evaluation.couponId,
  };
}

/* ------------------------------------------------------------------
 *  Payment snapshot — the authoritative, frozen payment terms.
 * ------------------------------------------------------------------ */

/**
 * The advance rules, derived from the order's FROZEN snapshot.
 *
 * `advanceRequired` + `advanceAmount` come from `paymentSnapshot`, which
 * was written at creation time from the store-wide advance rule (or a
 * per-order override the admin applied). An order created BEFORE this
 * feature existed has no snapshot, so it falls back to "no advance, pay
 * everything on delivery" — the exact behaviour it had before.
 */
export interface PaymentTerms {
  advanceRequired: boolean;
  advanceAmount: number;
  remainingOnDelivery: number;
  /** The amount that must be settled for the order to count as fully paid. */
  settlementTarget: number;
}

export function getPaymentTerms(order: {
  total: number;
  paymentSnapshot?: IPaymentSnapshot | null;
}): PaymentTerms {
  const snapshot = order.paymentSnapshot;
  const advanceRequired = snapshot?.advanceRequired === true;
  const advanceAmount = advanceRequired
    ? Math.max(0, Math.min(snapshot?.advanceAmount ?? 0, order.total))
    : 0;
  const remainingOnDelivery = Math.max(0, order.total - advanceAmount);
  return {
    advanceRequired,
    advanceAmount,
    remainingOnDelivery,
    /**
     * The order is only FULLY paid once the WHOLE amount is settled —
     * not merely once the advance is verified. With an advance, paying
     * the advance moves the order to `pending_verification`, never to
     * `paid`.
     */
    settlementTarget: order.total,
  };
}

/**
 * The store-wide advance rule, as configured by the admin in
 * `/admin/settings` → Orders.
 *
 * It applies to EVERY payment method — bKash, Nagad, Rocket, bank
 * transfer and Cash on Delivery alike. It used to be configured per
 * payment method, which meant repeating the same rule on every row.
 *
 * IT IS NOW THE FALLBACK, NOT THE RULE.
 *
 * The admin configures several advance OPTIONS on
 * `/admin/advance-options`, and the customer picks one at checkout.
 * This Settings pair is only consulted when the admin has configured NO
 * option at all — see `resolveAdvanceRule`.
 */
export interface AdvanceConfig {
  required: boolean;
  percent: number;
}

/**
 * The advance rule an order is priced by, resolved on the server.
 *
 * `payFullAmount` is the field that makes a 0% option expressible.
 *
 * WITHOUT IT, 0% IS AMBIGUOUS
 *
 * In the legacy model, `required: false` meant "nothing up front,
 * everything on delivery". In the new model, an option with
 * `percent: 0` means "pay the WHOLE amount up front" — the opposite.
 * Mapping it onto the old flag would quote ৳0 up front for an option
 * labelled "Pay Full Amount", and the customer would be told to send
 * nothing and then charged the full amount on delivery.
 *
 * So `payFullAmount: true` is the ONLY way to tell the two apart, and
 * it is frozen into the snapshot.
 */
export interface AdvanceRule extends AdvanceConfig {
  /** TRUE when the WHOLE amount is due up front (a 0% "pay in full" option). */
  payFullAmount: boolean;
  /** The option the customer chose. Null for a legacy/override order. */
  option: PublicAdvanceOption | null;
}

/**
 * Read the legacy store-wide advance rule from the Settings singleton.
 *
 * A settings document written before these fields existed reads as
 * "no advance required", which is exactly how the shop behaved before
 * the feature — so a missing row never demands money up front.
 */
export async function getGlobalAdvanceConfig(): Promise<AdvanceConfig> {
  const settings = await Settings.findById('global')
    .select('advancePaymentRequired advancePaymentPercent')
    .lean()
    .exec();

  const required = settings?.advancePaymentRequired === true;
  const percent = required
    ? Math.max(0, Math.min(Number(settings?.advancePaymentPercent) || 0, 100))
    : 0;

  return { required, percent };
}

/**
 * Resolve the advance rule for an order.
 *
 * THE RESOLUTION ORDER
 *
 *   1. The `advanceOptionId` the customer sent → resolved from the
 *      collection. An unknown id → 400. An inactive id → 400.
 *
 *   2. The per-order override (the admin's explicit decision for THIS
 *      order). Unchanged.
 *
 *   3. The FIRST ACTIVE option — the admin's configured default.
 *
 *   4. The legacy Settings rule — used ONLY when the admin has
 *      configured no option at all.
 *
 * WHY STEP 4 EXISTS
 *
 * Removing the legacy rule would silently change what customers owe: a
 * store charging 30% today would quote 0% up front after the deploy.
 * That is a unilateral change to a contractual payment term, so the
 * legacy setting stays as the fallback and the store keeps quoting
 * exactly what it quoted before until the admin configures an option.
 *
 * WHY AN ABSENT ID FALLS BACK RATHER THAN 400s
 *
 * The admin's Manual Order Form has no advance radio and must still
 * produce a valid order, and an old cached checkout bundle would
 * otherwise hard-block.
 *
 * WHY AN UNKNOWN ID 400s RATHER THAN FALLING BACK
 *
 * Falling back would mean a tampered or stale id silently produces a
 * DIFFERENT advance than the customer was shown. A loud 400 is the
 * honest answer — the same reasoning as `resolveShippingOption`.
 *
 * IT NEVER SEEDS
 *
 * `ensureDefaultAdvanceOptions()` runs only on the public endpoint. If
 * the resolver seeded, the legacy fallback would become unreachable and
 * a store with no options would silently gain one — changing what its
 * customers owe. This is a deliberate divergence from the shipping
 * module.
 */
/**
 * Look up one advance option by id, for the paths that need the option's
 * IDENTITY without needing it to be the source of the percentage.
 *
 * Returns `null` for an unknown id or the internal seed marker. It does
 * NOT throw — the caller decides whether a missing option is fatal. The
 * override branch needs it to be non-fatal, because an override can be
 * applied to an order whose option was later deleted.
 */
async function findAdvanceOption(
  advanceOptionId: string,
  activeOnly: boolean
): Promise<PublicAdvanceOption | null> {
  const option = await AdvanceOption.findOne({
    _id: advanceOptionId,
    isSeedMarker: { $ne: true },
  }).lean();
  if (!option) return null;
  /* A DEACTIVATED option is still the order's own option — the admin's
   * edit must not 400 because the store deactivated the option after the
   * customer chose it. */
  if (activeOnly && !option.isActive) return null;

  return {
    id: String(option._id),
    name: option.name,
    percent: Number(option.percent) || 0,
    description: option.description ?? '',
    displayOrder: option.displayOrder ?? 0,
  };
}

async function resolveAdvanceRule(
  advanceOptionId?: string,
  override?: AdvanceConfig,
  activeOnly = true
): Promise<AdvanceRule> {
  /**
   * Step 2 — the admin's per-order override wins over everything.
   *
   * BUT THE OPTION'S IDENTITY IS STILL RESOLVED.
   *
   * The override changes the PERCENTAGE for this one order; it does not
   * erase which option the customer chose. If the override branch returned
   * `option: null`, the rebuilt snapshot would store a null
   * `advanceOptionId` — and clearing the override later would fall back to
   * whatever option happens to sort first NOW, silently re-pricing an
   * order the customer had already agreed to different terms for.
   *
   * So the option is looked up either way, and only its percentage is
   * overridden. `payFullAmount` follows the OVERRIDE (the admin said 30%,
   * so it is a 30% advance — not a full payment), while the name and
   * description stay the ones the customer read at checkout.
   */
  const overrideApplies = override !== undefined && override !== null;

  if (overrideApplies) {
    const chosen = advanceOptionId
      ? await findAdvanceOption(advanceOptionId, activeOnly)
      : null;

    return {
      required: override!.required === true,
      percent: override!.percent,
      payFullAmount: false,
      option: chosen,
    };
  }

  if (advanceOptionId) {
    /* The internal seed marker is not an advance option, so it must not
     * be resolvable by id — it is filtered out here, exactly as it is
     * from every listing. */
    const option = await AdvanceOption.findOne({
      _id: advanceOptionId,
      isSeedMarker: { $ne: true },
    }).lean();
    if (!option) {
      throw ApiError.badRequest('Choose an advance option');
    }
    if (activeOnly && !option.isActive) {
      throw ApiError.badRequest('This advance option is no longer available');
    }
    return {
      required: true,
      percent: Math.max(0, Math.min(Number(option.percent) || 0, 100)),
      payFullAmount: Number(option.percent) === 0,
      option: {
        id: String(option._id),
        name: option.name,
        percent: Number(option.percent) || 0,
        description: option.description ?? '',
        displayOrder: option.displayOrder ?? 0,
      },
    };
  }


  /* Step 3 — the admin's configured default. */
  const first = await getFirstActiveAdvanceOption();
  if (first) {
    return {
      required: true,
      percent: first.percent,
      payFullAmount: first.percent === 0,
      option: first,
    };
  }

  /* Step 4 — the legacy Settings rule. */
  const legacy = await getGlobalAdvanceConfig();
  return {
    required: legacy.required,
    percent: legacy.percent,
    payFullAmount: false,
    option: null,
  };
}

/**
 * Build the immutable payment snapshot for a new order.
 *
 * The backend is AUTHORITATIVE: the percentage comes from the stored
 * configuration — the advance option the customer chose, or a per-order
 * override the admin applied to this specific order — never from the
 * request body. The storefront sends only an `advanceOption` id;
 * `createOrderSchema` is `.strict()`, so a client-supplied
 * `advanceAmount` / `advancePaymentPercent` is rejected as an unknown
 * key before it ever reaches this function.
 *
 * An order with NO payment method has no snapshot at all: there is no
 * method to pay with, so there are no payment terms to record.
 */
async function buildPaymentSnapshot(
  paymentMethodId: string | undefined,
  total: number,
  advanceOverride?: AdvanceConfig,
  advanceOptionId?: string,
  /**
   * FALSE only on the admin's order-edit rebuild path: a DEACTIVATED
   * option must not 400 the admin's payment-method edit — the order
   * keeps the terms it was created with.
   */
  optionActiveOnly = true
): Promise<IPaymentSnapshot | undefined> {
  if (!paymentMethodId) return undefined;

  const method = await PaymentMethod.findById(paymentMethodId)
    .select('name type accountNumber accountName instructions isActive')
    .lean()
    .exec();
  if (!method) return undefined;

  const rule = await resolveAdvanceRule(
    advanceOptionId,
    advanceOverride,
    optionActiveOnly
  );

  /**
   * A DISABLED advance must never influence any calculation, so the
   * percentage is forced to 0 and the amount to 0 regardless of what the
   * configuration happens to contain.
   */
  const advanceRequired = rule.required === true;
  const advancePercent = advanceRequired
    ? Math.max(0, Math.min(Number(rule.percent) || 0, 100))
    : 0;

  /**
   * The "pay the whole amount up front" option. Its percentage is 0 —
   * which would otherwise read as "no advance" — so the amount is the
   * TOTAL and nothing is left for delivery.
   */
  const payFullAmount = advanceRequired && rule.payFullAmount === true;

  /**
   * BDT rounding: the shop prices in whole taka, so the advance is
   * rounded to the nearest whole taka. `Math.round` (not `floor`) means
   * a 30% advance on ৳1,667 is ৳500 rather than ৳499.
   */
  const advanceAmount = payFullAmount
    ? total
    : advanceRequired
      ? Math.min(total, Math.round((total * advancePercent) / 100))
      : 0;
  const remainingOnDelivery = Math.max(0, total - advanceAmount);

  return {
    methodName: method.name ?? '',
    methodType: method.type ?? '',
    advanceRequired: advanceAmount > 0,
    advancePercent,
    advanceAmount,
    remainingOnDelivery,
    totalAmount: total,
    accountNumber: method.accountNumber ?? '',
    accountName: method.accountName ?? '',
    instructions: (method.instructions as string[]) ?? [],
    payFullAmount,
    advanceOptionId: rule.option?.id ?? null,
    advanceOptionName: rule.option?.name ?? '',
    advanceOptionDescription: rule.option?.description ?? '',
  };
}

/* ------------------------------------------------------------------
 *  Create — orchestrator: validate → price → deduct inventory → mint
 *  order number → reserve coupon → save.
 * ------------------------------------------------------------------ */

export async function createOrder(
  input: {
    /** The customer account the order belongs to. Absent for guest orders. */
    customer?: string;
    /** Guest buyer details. Present only on anonymous checkout orders. */
    guestInfo?: IGuestInfo;
    orderSource: 'online' | 'manual';
    items: { product: string; size: ProductSize; quantity: number }[];
    combos?: { combo: string; quantity: number }[];
    shippingAddress: { label?: string; district: string; area: string; address: string };
    /**
     * The delivery zone the customer was quoted at checkout.
     *
     * When present it is AUTHORITATIVE — the order is charged the rate
     * for this zone. When absent (an admin entering an order by hand) the
     * zone is derived from the district instead.
     */
    shippingZone?: ShippingZoneId;
    /**
     * The id of the chosen shipping option.
     *
     * When present it is AUTHORITATIVE — the order is charged the price
     * stored on that option. Only an id travels with the request; the
     * price is read from the database.
     */
    shippingOptionId?: string;
    /**
     * The id of the delivery partner (courier) the customer chose.
     *
     * When present it is AUTHORITATIVE — the order records that courier.
     * Only an id travels with the request; the name is resolved from the
     * static partner list in the code.
     */
    deliveryPartnerId?: string;
    /**
     * The id of the advance option the customer chose.
     *
     * When present it is AUTHORITATIVE — the order records the option's
     * percentage and description. Only an id travels with the request;
     * the percentage is read from the database.
     *
     * When ABSENT, the server resolves the admin's default (the first
     * active option), or the legacy Settings rule when no option is
     * configured.
     */
    advanceOptionId?: string;
    paymentMethod?: string;
    couponCode?: string;
    notes?: string;
    /**
     * Payment evidence (sender mobile + TrxID) supplied at checkout.
     *
     * `senderMobile` is optional because a BANK TRANSFER has no sender
     * mobile — the customer supplies the bank's reference number alone,
     * which rides in `transactionId`.
     */
    paymentDetails?: { senderMobile?: string; transactionId: string };
    /** Client idempotency key — a retry with the same key returns the original order. */
    idempotencyKey?: string | null;
  },
  actorId: string
): Promise<PublicOrder> {
  /* (0) Idempotency — a retried request must not create a second order or
   *     deduct stock twice. The unique sparse index on `idempotencyKey`
   *     makes this safe under concurrency. */
  if (input.idempotencyKey) {
    const existing = await Order.findOne({
      idempotencyKey: input.idempotencyKey,
    })
      .populate('customer', 'name phone email role')
      .populate('paymentMethod')
      .lean()
      .exec();
    if (existing) {
      return toPublicOrder(existing as unknown as OrderDoc);
    }
  }

  /* (0b) Resolve WHO this order belongs to.
   *
   * Three cases, and exactly one must apply:
   *   - guest checkout  → `guestInfo` present, `customer` absent
   *   - customer online → `customer` present, matching the signed-in actor
   *   - admin manual    → `customer` present, actor is an admin
   *
   * The route guard already refuses a mismatched `customer`, but the
   * service re-checks so that no other caller can bypass it. */
  const isGuestOrder = !!input.guestInfo && !input.customer;

  if (!isGuestOrder && !input.customer) {
    throw ApiError.badRequest(
      'Either a customer account or guest details are required to place an order'
    );
  }
  if (isGuestOrder && input.customer) {
    throw ApiError.badRequest(
      'Provide either a customer account or guest details, not both'
    );
  }

  /* The guest needs a real `User` row so they show up in Admin Orders and
   * the Admin Customers module. The order ALSO stores an immutable
   * `guestInfo` snapshot — that snapshot is the authoritative record of
   * what the shopper typed. */
  let customerId: string | null = input.customer ?? null;
  if (isGuestOrder && input.guestInfo) {
    const guest = await findOrCreateGuestUser(input.guestInfo);
    customerId = guest.id;
  }

  /* (1) Re-validate with calculate() to lock in prices */
  const settings = await Settings.findById('global').lean().exec();

  /**
   * THE DELIVERY OPTION THIS ORDER IS PRICED ON.
   *
   * THE CUSTOMER'S CHOICE WINS.
   *
   * The storefront quotes the order from the delivery radio the customer
   * ticked, and the order-preview endpoint prices it from that same
   * choice. The checkout sends it as `shippingOptionId`, so the order is
   * charged EXACTLY what the customer was shown — and the price comes
   * from the database, never from the request.
   *
   * Previously the zone was always RE-DERIVED from the district string in
   * the address. That was wrong, because the checkout has TWO independent
   * controls: a delivery radio and a city dropdown. A customer who ticked
   * "Inside Chattogram" but whose city is Dhaka was quoted ৳60 delivery
   * and charged ৳120 — and because the advance is a share of the total,
   * they were told to send a different advance than the order recorded,
   * which then failed manual payment verification as an under-paid order.
   *
   * The district heuristic below is now only a FALLBACK, for orders that
   * carry no explicit option: an admin entering an order by hand has no
   * delivery radio, and the address is the best signal available there.
   */
  const shippingZone: ShippingZoneId =
    input.shippingZone ??
    ((input.shippingAddress.district ?? '').toLowerCase().includes('chattogram') ||
    (input.shippingAddress.district ?? '').toLowerCase().includes('chattagram') ||
    (input.shippingAddress.area ?? '').toLowerCase().includes('ctg')
      ? 'inside-ctg'
      : 'outside-ctg');
  const calc = await calculateOrder({
    items: input.items,
    combos: input.combos,
    shippingOptionId: input.shippingOptionId,
    shippingZone,
    deliveryPartnerId: input.deliveryPartnerId,
    couponCode: input.couponCode,
  });

  if (calc.items.some((i) => !i.inStock)) {
    throw ApiError.badRequest('One or more items are out of stock');
  }
  if (calc.combos.some((c) => !c.inStock)) {
    throw ApiError.badRequest('One or more combos are out of stock');
  }

  /**
   * The shipping charge is taken FROM the calculator, not re-derived.
   *
   * It used to be re-computed here straight from the Settings rates,
   * while `calc.total` was computed by `calculateOrder` — which applies
   * the free-shipping rule. When free shipping kicked in, the order's
   * own fields said `250 - 100 + 60 = 210` while `total` was `150`, and
   * the invoice and the confirmation email rendered exactly those
   * contradicting rows.
   *
   * `calc.shippingCharge` is the same figure `calc.total` was built
   * from, so the two can never disagree.
   */
  const shippingCharge = calc.shippingCharge;

  /* (2) Inventory deduction — FIFO across the product's batches. We
   *     compute the future order id BEFORE deducting so the log row's
   *     referenceId is accurate. Mongo's _id is generated on the client;
   *     use the pre-generated id (mongoose uses ObjectId by default). */
  const futureOrderId = new (await import('mongoose')).Types.ObjectId().toString();

  /** Everything we consume, so a mid-flight failure can be compensated. */
  const consumed: { batch: string; millilitres: number }[] = [];

  try {
    const builtItems: PublicOrder['items'] = [];
    for (const resolved of calc.items) {
      const allocations = await consumeFifo(
        resolved.product.id,
        resolved.millilitres,
        {
          referenceId: futureOrderId,
          note: `Order line — ${resolved.product.name} (${resolved.size})`,
          actorId,
        }
      );
      consumed.push(...allocations);
      builtItems.push({
        product: resolved.product,
        size: resolved.size,
        quantity: resolved.quantity,
        millilitres: resolved.millilitres,
        unitPrice: resolved.unitPrice,
        totalPrice: resolved.totalPrice,
        atomizer: resolved.atomizer,
        stockAllocations: allocations,
      });
    }

    /* (3) Combo expansion — each component consumes from its product's pool */
    const builtCombos: PublicOrder['combos'] = [];
    if (input.combos && input.combos.length) {
      const combosById = new Map(
        (
          await Combo.find({ _id: { $in: input.combos.map((c) => c.combo) } })
            .select('name slug comboPrice products')
            .lean()
            .exec()
        ).map((c) => [String(c._id), c])
      );

      for (const cl of input.combos) {
        const combo = combosById.get(cl.combo);
        if (!combo) throw ApiError.badRequest(`Unknown combo: ${cl.combo}`);
        const components: PublicOrderCombo['components'] = [];
        for (const comp of combo.products) {
          const componentProductId = String(comp.product);
          const ml = (comp.millilitres as number) * cl.quantity;
          const allocations = await consumeFifo(componentProductId, ml, {
            referenceId: futureOrderId,
            note: `Combo line — ${combo.name} (${comp.size})`,
            actorId,
          });
          consumed.push(...allocations);
          components.push({
            product: componentProductId,
            size: comp.size,
            ml: comp.millilitres as number,
            stockAllocations: allocations,
          });
        }
        builtCombos.push({
          combo: { id: cl.combo, name: combo.name, slug: combo.slug },
          quantity: cl.quantity,
          unitPrice: combo.comboPrice,
          totalPrice: combo.comboPrice * cl.quantity,
          components,
        });
      }
    }

    /* (4) Reserve coupon atomically.
   *
   *     THE CRITICAL FIX. This block used to be guarded by
   *     `calc.coupon?.applied && calc.discount > 0` — which meant an
   *     INVALID, expired, over-limit or below-minimum coupon simply
   *     SKIPPED the reservation, and the order was created anyway at
   *     full price with the bogus code written onto it. The customer
   *     had been told "you saved ৳X" on the checkout screen and was
   *     charged full price.
   *
   *     Now an unusable coupon REJECTS the order with a clear reason.
   *     The atomic reservation itself lives in `coupon.service.ts`
   *     (`reserveCoupon`), which guards the increment with the real
   *     `usageLimit` so two customers racing for the last slot cannot
   *     both win, and records the redemption against the customer so
   *     the per-customer limit is enforced. */
    let couponRef: string | null = null;
    if (input.couponCode) {
      const preview = calc.coupon;
      if (!preview?.applied) {
        throw ApiError.badRequest(
          preview?.reason ?? 'Coupon code is not valid'
        );
      }
      if (calc.discount <= 0) {
        throw ApiError.badRequest(
          'This coupon code does not apply to your cart'
        );
      }
      couponRef = await reserveCoupon(preview.couponId ?? '', {
        userId: customerId,
        guestPhone: isGuestOrder ? (input.guestInfo?.phone ?? null) : null,
      });
    }

    /* (5) Persist the order. The pre-validate hook fills orderNumber +
   *     invoiceNumber if missing. */
    /**
     * The immutable payment snapshot.
     *
     * Computed HERE, from the stored PaymentMethod record, so the
     * backend — not the browser — decides the advance amount. The
     * snapshot is frozen onto the order, which means a later edit to the
     * admin's payment-method config cannot change what this customer
     * owes, what the confirmation email said, or what the admin's
     * verification screen compares against.
     */
    const paymentSnapshot = await buildPaymentSnapshot(
      input.paymentMethod,
      calc.total,
      undefined,
      input.advanceOptionId
    );

    const created = await Order.create({
      _id: futureOrderId,
      customer: customerId,
      /**
       * The "pending" step's timestamp.
       *
       * Written HERE, in the insert, because the moment the document is
       * created IS the moment the customer placed the order. The
       * storefront falls back to `createdAt` for orders created before
       * this field existed.
       */
      placedAt: new Date(),
      /**
       * Immutable snapshot of the guest buyer's details. Written only for
       * guest orders — for registered customers the `User` account IS the
       * source of truth and no snapshot is needed.
       */
      ...(isGuestOrder && input.guestInfo
        ? { guestInfo: input.guestInfo }
        : {}),
      orderSource: input.orderSource,
      items: builtItems.map((item) => ({
        product: item.product.id,
        size: item.size,
        quantity: item.quantity,
        millilitres: item.millilitres,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
        /**
         * Immutable snapshot of the bottle the customer chose, INCLUDING
         * the surcharge that was actually charged. Written here so a later
         * admin price edit cannot rewrite the terms of an existing order.
         */
        atomizer: item.atomizer,
        productSnapshot: {
          name: item.product.name,
          slug: item.product.slug,
          image: item.product.image ?? { url: '', fileId: '' },
        },
        stockAllocations: item.stockAllocations,
      })),
      combos: builtCombos.map((c) => ({
        combo: c.combo.id,
        name: c.combo.name,
        slug: c.combo.slug,
        quantity: c.quantity,
        unitPrice: c.unitPrice,
        totalPrice: c.totalPrice,
        components: c.components,
      })),
      subtotal: calc.subtotal,
      discount: calc.discount,
      couponCode: input.couponCode?.toUpperCase() ?? null,
      couponRef,
      shippingCharge,
      /**
       * The zone the order was quoted AND charged on, frozen so the
       * delivery figure stays explainable after the admin edits the
       * zone rates.
       */
      shippingZone,
      /**
       * The shipping option, frozen as a snapshot.
       *
       * The order keeps the option's NAME, DESCRIPTION and the price
       * that was actually charged. An admin renaming "Inside Chattogram"
       * to "Chattogram City" or re-pricing it to ৳80 later does NOT
       * rewrite this order — the invoice and the order detail read this
       * snapshot, never the live ShippingOption document.
       */
      shippingSnapshot: calc.shippingOption,
      /**
       * The courier, frozen as a snapshot.
       *
       * The order keeps the partner's NAME and tagline as they were when
       * the customer placed it. A later change to the static partner list
       * in the code does NOT rewrite this order — the order detail and
       * the invoice read this snapshot.
       */
      deliveryPartnerSnapshot: calc.deliveryPartner,
      total: calc.total,
      /**
       * HOW MUCH THE STORE HAS ACTUALLY RECEIVED.
       *
       * Zero at creation, ALWAYS — even when the customer supplied a
       * transaction ID. A TrxID is the customer's CLAIM that they paid; it
       * is not proof that the money arrived. Counting it here would let an
       * unpaid order look paid in the admin panel and on the invoice, so
       * the money could be shipped without ever being collected.
       *
       * `paidAmount` moves only when an admin records a payment against
       * the order — see `recordOrderPayment`.
       */
      paidAmount: 0,
      paymentMethod: input.paymentMethod ?? null,
      /**
       * Frozen payment terms. Only written when the order actually has a
       * payment method — an order with no method has no advance, so the
       * snapshot would be noise.
       */
      ...(paymentSnapshot ? { paymentSnapshot } : {}),
      /**
       * THE INITIAL PAYMENT STATUS.
       *
       * 'unpaid' — nothing claimed, nothing received.
       *
       * 'pending_verification' — the customer DID claim to have paid, by
       * supplying a transaction ID at checkout. This is the honest reading
       * of what the store knows: money is claimed but not yet confirmed.
       *
       * It used to be 'unpaid' in both cases, which made the admin panel
       * say "Unpaid" for an order the customer had already paid the
       * advance on — the admin had to cross-check every order against the
       * customer's screenshot to know a payment was even claimed, and
       * 'unpaid' read as "this customer has not paid" rather than "this
       * payment has not been checked yet".
       *
       * 'paid' is deliberately NOT reachable here. Only an admin can
       * settle an order, and only once the whole amount is in.
       */
      paymentStatus: input.paymentDetails?.transactionId?.trim()
        ? 'pending_verification'
        : 'unpaid',
      orderStatus: 'pending',
      shippingAddress: input.shippingAddress,
      notes: input.notes ?? '',
      /**
       * Payment evidence the customer supplied at checkout (bKash/Nagad
       * sender number + TrxID). Stored so the admin can verify the payment
       * against the customer's screenshot without asking them again.
       */
      ...(input.paymentDetails
        ? { paymentDetails: input.paymentDetails }
        : {}),
      /**
       * Only set when the client supplied a key. Writing `null` explicitly
       * would defeat the sparse unique index — MongoDB only skips ABSENT
       * fields, so two keyless orders would collide on `idempotencyKey: null`.
       */
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      /**
       * A guest order gets a cryptographically secure public token so its
       * status can be looked up anonymously WITHOUT exposing the
       * sequential, guessable `orderNumber` as the capability.
       *
       * Registered orders do not need one — they are fetched through the
       * authenticated `/users/me/orders` route.
       */
      ...(isGuestOrder ? { publicToken: generatePublicToken() } : {}),
      inventoryReversed: false,
      /**
       * The authenticated actor. A guest order has NO actor — we leave the
       * field absent rather than substituting an admin id, because
       * `createdBy` answers "who placed this order" and the truthful answer
       * for a guest is "nobody we can identify as a staff member".
       */
      ...(actorId ? { createdBy: actorId } : {}),
    });

    return toPublicOrder(created as unknown as OrderDoc);
  } catch (err) {
    /* (6) Compensating action. There are no Mongo transactions available
   *     (standalone deployment), so a failure after the stock was
   *     consumed must restore it explicitly — into the SAME batches. */
    if (consumed.length > 0) {
      await rollbackConsumption(consumed, {
        referenceId: futureOrderId,
        note: 'Order creation failed — stock restored',
        actorId,
      });
    }
    throw err;
  }
}

/* ------------------------------------------------------------------
 *  Status transitions
 * ------------------------------------------------------------------ */

/**
 * The field that records WHEN a given status was reached.
 *
 * A FIXED FIELD PER STATUS (rather than a `statusHistory` array) so
 * the storefront reads a step's time with one predictable key and the
 * backend writes it with one `$set` key.
 *
 * `pending` is not here — its time is `placedAt`, written at creation,
 * because "pending" is not a transition anybody performs; it is simply
 * where every order starts.
 */
const STATUS_TIMESTAMP_FIELD: Partial<Record<OrderStatus, string>> = {
  confirmed: 'confirmedAt',
  processing: 'processingAt',
  shipped: 'shippedAt',
  delivered: 'deliveredAt',
  cancelled: 'cancelledAt',
  returned: 'returnedAt',
};

/**
 * Build the `$set` payload for a status transition.
 *
 * The status AND its timestamp go into the SAME `findOneAndUpdate`,
 * so the two can never disagree — there is no instant where the order
 * says "shipped" but records no time, and none where a time exists
 * for a status the order never reached.
 *
 * A status is reachable at most ONCE (`ORDER_STATUS_TRANSITIONS` is a
 * DAG with no cycles and no re-entry), so an unconditional stamp is
 * safe: a duplicate transition is rejected by the transition validation
 * before it ever reaches this function.
 */
function buildStatusSet(next: OrderStatus, now: Date): Record<string, unknown> {
  const set: Record<string, unknown> = { orderStatus: next };
  const field = STATUS_TIMESTAMP_FIELD[next];
  if (field) set[field] = now;
  return set;
}

export async function updateOrderStatus(
  id: string,
  next: OrderStatus,
  actorId: string,
  reason?: string
): Promise<PublicOrder> {
  const doc = (await Order.findById(id).lean().exec()) as OrderDoc | null;
  if (!doc) throw ApiError.notFound('Order not found');

  const allowed = ORDER_STATUS_TRANSITIONS[doc.orderStatus] ?? [];
  if (!allowed.includes(next)) {
    throw ApiError.badRequest(
      `Cannot transition order from ${doc.orderStatus} to ${next}`
    );
  }

  /**
   * ONE timestamp for the whole transition.
   *
   * The status and its time are written together, so they can never
   * disagree; and the inventory-reversal note below — which carries its
   * own timestamp inside the inventory log — cannot drift from the
   * status stamp either.
   */
  const now = new Date();

  /* Reverse inventory on transitions to cancelled / returned — exactly once.
   *
   * The `inventoryReversed` flag is CLAIMED ATOMICALLY FIRST. Two
   * concurrent cancel requests would otherwise both read
   * `inventoryReversed: false` and both restore the same ml — a double
   * credit. The claim is a single `findOneAndUpdate` whose filter
   * requires the flag to still be false, so exactly one caller wins.
   *
   * Restoration is EXACT: each order line and combo component persisted
   * the `stockAllocations` (which batches it drew from, and how much)
   * at the time of the sale. We credit those same batches back — never
   * a "find the batch for this product" guess, which would be ambiguous
   * once a product has several purchase batches.
   *
   * `restoreAllocations` touches `remainingMl` ONLY. `totalMl` is the
   * physical capacity of the bottles and never changes when a sale is
   * undone (the liquid always existed). */
  if (next === 'cancelled' || next === 'returned') {
    const claimed = await Order.findOneAndUpdate(
      { _id: id, inventoryReversed: false },
      { $set: { inventoryReversed: true } },
      { new: true }
    ).lean();

    // Someone else already claimed the reversal — do not restore twice.
    if (!claimed) {
      /**
       * This path STILL stamps the status timestamp.
       *
       * It exists because two concurrent cancels raced and one of them
       * won the inventory-reversal claim. The loser still performs the
       * status write — and it must carry the timestamp too, or the
       * order could end up `cancelled` with no `cancelledAt`, and the
       * customer's timeline would be missing the moment the order
       * ended.
       */
      const updated = (await Order.findOneAndUpdate(
        { _id: id },
        { $set: buildStatusSet(next, now) },
        { new: true, runValidators: true }
      )
        .lean()
        .exec()) as OrderDoc | null;
      if (!updated) throw ApiError.notFound('Order not found');
      return toPublicOrder(updated);
    }

    const allocations: StockAllocation[] = [];
    for (const item of claimed.items ?? []) {
      for (const alloc of item.stockAllocations ?? []) {
        allocations.push({
          batch: String((alloc.batch as unknown as { toString(): string }).toString()),
          millilitres: alloc.millilitres,
        });
      }
    }
    for (const combo of claimed.combos ?? []) {
      for (const comp of combo.components ?? []) {
        for (const alloc of comp.stockAllocations ?? []) {
          allocations.push({
            batch: String((alloc.batch as unknown as { toString(): string }).toString()),
            millilitres: alloc.millilitres,
          });
        }
      }
    }

    if (allocations.length > 0) {
      await restoreAllocations(allocations, {
        referenceId: String(claimed._id),
        note: `Reversed order ${claimed.orderNumber} (${next})${reason ? ` — ${reason}` : ''}`,
        actorId,
      });
    }

    /**
     * Give the coupon's use BACK.
     *
     * The use was consumed when the order was placed, but the order
     * never completed. Without this, a `usageLimit: 1` coupon was
     * burned permanently by a cancelled order and the next customer was
     * told "Coupon limit reached" even though nobody had ever received
     * a discount.
     *
     * Claimed ATOMICALLY, exactly like the inventory reversal above, so
     * two concurrent cancel requests cannot both release the use. The
     * claim and the release are two separate writes, so the release is
     * attempted only by the caller that won the claim.
     */
    if (claimed.couponRef) {
      const couponClaimed = await Order.findOneAndUpdate(
        { _id: id, couponReleased: false },
        { $set: { couponReleased: true } },
        { new: true }
      ).lean();
      if (couponClaimed) {
        await releaseCoupon(String(claimed.couponRef));
      }
    }
  }

  const updated = (await Order.findOneAndUpdate(
    { _id: id },
    { $set: buildStatusSet(next, now) },
    { new: true, runValidators: true }
  )
    .lean()
    .exec()) as OrderDoc | null;
  return toPublicOrder(updated);
}

export async function updatePaymentStatus(
  id: string,
  paymentStatus: PaymentStatus
): Promise<PublicOrder> {
  const existing = (await Order.findById(id).lean().exec()) as OrderDoc | null;
  if (!existing) throw ApiError.notFound('Order not found');

  /**
   * When an admin manually flips to 'paid', the order is settled in
   * full, so `paidAmount` is set to the order total (the invoice then
   * shows fully paid). For any other transition we leave `paidAmount`
   * alone — partial payments survive the status flip.
   *
   * NOTE: with an advance payment configured, 'paid' still means the
   * WHOLE order is settled. Flipping to 'paid' after only the advance
   * was verified would be wrong, so the admin UI must not offer 'paid'
   * until the remaining-on-delivery amount is also collected.
   */
  const set: Record<string, unknown> = { paymentStatus };
  if (paymentStatus === 'paid' && existing.paymentStatus !== 'paid') {
    set.paidAmount = existing.total;
  }

  const updated = (await Order.findOneAndUpdate(
    { _id: id },
    { $set: set },
    { new: true, runValidators: true }
  )
    .lean()
    .exec()) as OrderDoc | null;
  if (!updated) throw ApiError.notFound('Order not found');
  return toPublicOrder(updated);
}

export async function cancelOrder(
  id: string,
  actorId: string,
  reason?: string
): Promise<PublicOrder> {
  return updateOrderStatus(id, 'cancelled', actorId, reason);
}

/**
 * The override as an `AdvanceConfig`, or `undefined` when there is none.
 *
 * `undefined` is meaningful: it means "no override — resolve from the
 * advance options", which is different from an override of `0` ("no
 * advance for this order").
 */
function overrideToConfig(
  override: number | null | undefined
): AdvanceConfig | undefined {
  if (override === null || override === undefined) return undefined;
  return { required: override > 0, percent: override };
}

/**
 * Admin edit of an order's details.
 *
 * Two things can invalidate the frozen payment snapshot:
 *
 *   - the order's PAYMENT METHOD changed, or
 *   - the admin set a per-order advance override.
 *
 * In both cases the snapshot is REBUILT so the order's account details
 * and its advance terms always describe the same payment method. Leaving
 * a stale snapshot behind is what previously let an order show the new
 * method's account number next to the old method's advance terms.
 *
 * The rebuild uses the order's EXISTING total — the admin is adjusting
 * payment terms, not re-pricing the order.
 *
 * NOTE: if the confirmation email was already sent, it still quotes the
 * old terms. The email is not re-sent automatically (that would re-spam
 * the customer without the admin asking); the admin panel warns instead.
 */
export async function updateOrderDetails(
  id: string,
  input: Record<string, unknown>
): Promise<PublicOrder> {
  const picked = pickWritable(input, WRITABLE_ORDER_KEYS);
  if (Object.keys(picked).length === 0) return getOrderById(id);

  /**
   * The update payload. It starts as the whitelisted admin fields and may
   * also carry a REBUILT payment snapshot, which is not itself an
   * admin-writable field — it is derived, never accepted from the body.
   */
  const set: Record<string, unknown> = { ...picked };

  const existing = (await Order.findById(id).lean().exec()) as OrderDoc | null;
  if (!existing) throw ApiError.notFound('Order not found');

  /**
   * The method the order had BEFORE this edit, and the one it will have
   * after. `undefined` means "no payment method", which has no snapshot.
   */
  const existingMethodId = existing.paymentMethod
    ? String(existing.paymentMethod)
    : undefined;
  const nextMethodId =
    'paymentMethod' in set
      ? ((set.paymentMethod as string | null) ?? undefined)
      : existingMethodId;

  /**
   * The effective override after the edit. `null` clears an override and
   * hands the order back to the store-wide rule.
   */
  const nextOverride =
    'advancePaymentPercentOverride' in set
      ? ((set.advancePaymentPercentOverride as number | null) ?? null)
      : (existing.advancePaymentPercentOverride ?? null);

  const methodChanged = nextMethodId !== existingMethodId;
  const overrideChanged =
    (nextOverride ?? null) !== (existing.advancePaymentPercentOverride ?? null);

  /* The payment terms only need rebuilding when something that feeds
   * them actually changed. */
  if (methodChanged || overrideChanged) {
    /**
     * THE ORDER'S OWN CHOSEN OPTION — not the current first-active one.
     *
     * Re-resolving from the collection would let an unrelated admin
     * change rewrite what this customer owes: if a new option is added
     * at the top of the list and the admin then edits this order's
     * payment method, the rebuild would silently re-price the order at
     * the new option's percentage.
     *
     * The order's own option is used instead, and it is resolved
     * WITHOUT the active check — a DEACTIVATED option must not 400 the
     * admin's payment-method edit. The order keeps the terms it was
     * created with. Only a DELETED option falls back to the normal
     * resolution.
     */
    const ownOptionId = existing.paymentSnapshot?.advanceOptionId ?? undefined;
    const ownOption = ownOptionId
      ? await AdvanceOption.findOne({
          _id: ownOptionId,
          isSeedMarker: { $ne: true },
        }).lean()
      : null;

    const snapshot = await buildPaymentSnapshot(
      nextMethodId,
      existing.total,
      overrideToConfig(nextOverride),
      ownOption ? String(ownOption._id) : undefined,
      /* A DEACTIVATED option must not 400 the admin's edit. */
      false
    );
    set.paymentSnapshot = snapshot ?? null;
  }

  const updated = (await Order.findOneAndUpdate(
    { _id: id },
    { $set: set },
    { new: true, runValidators: true, context: 'query' }
  )
    .lean()
    .exec()) as OrderDoc | null;
  if (!updated) throw ApiError.notFound('Order not found');
  return toPublicOrder(updated);
}

/* ------------------------------------------------------------------
 *  Manual reviews (admin-only, multiple per order)
 * ------------------------------------------------------------------ */

export async function listOrderReviews(orderId: string): Promise<PublicOrderReview[]> {
  const order = await Order.exists({ _id: orderId });
  if (!order) throw ApiError.notFound('Order not found');
  const docs = (await OrderReview.find({ orderId })
    .sort({ createdAt: -1 })
    .lean()
    .exec()) as (IOrderReview & { _id: unknown; createdBy: unknown; createdAt?: Date; updatedAt?: Date })[];
  if (docs.length === 0) return [];
  const userIds = Array.from(
    new Set(docs.map((d) => String(d.createdBy)))
  );
  const users = await User.find({ _id: { $in: userIds } })
    .select('name')
    .lean()
    .exec();
  const nameById = new Map(
    users.map((u) => [String(u._id), (u as { name?: string }).name ?? ''])
  );
  return docs.map((d) => ({
    id: String(d._id),
    orderId: String(d.orderId),
    image:
      d.image?.url && d.image?.fileId
        ? { url: d.image.url, fileId: d.image.fileId }
        : undefined,
    comment: d.comment && d.comment.length > 0 ? d.comment : undefined,
    createdBy: { id: String(d.createdBy), name: nameById.get(String(d.createdBy)) ?? '' },
    createdAt: d.createdAt?.toISOString?.(),
    updatedAt: d.updatedAt?.toISOString?.(),
  }));
}

export async function createOrderReview(
  orderId: string,
  body: { image?: { url: string; fileId: string }; comment?: string },
  actorId: string
): Promise<PublicOrderReview> {
  const order = await Order.exists({ _id: orderId });
  if (!order) throw ApiError.notFound('Order not found');

  const hasImage = !!(body.image?.url && body.image?.fileId);
  const hasComment = !!(body.comment && body.comment.trim().length > 0);
  if (!hasImage && !hasComment) {
    throw ApiError.badRequest('At least one of image or comment is required');
  }

  const created = await OrderReview.create({
    orderId,
    image: hasImage ? { url: body.image!.url, fileId: body.image!.fileId } : undefined,
    comment: hasComment ? body.comment!.trim() : '',
    createdBy: actorId,
  });

  const actor = await User.findById(actorId).select('name').lean().exec();
  const populated = created as unknown as OrderReviewDoc;
  return {
    id: String(populated._id),
    orderId: String(populated.orderId),
    image:
      populated.image?.url && populated.image?.fileId
        ? { url: populated.image.url, fileId: populated.image.fileId }
        : undefined,
    comment:
      populated.comment && populated.comment.length > 0
        ? populated.comment
        : undefined,
    createdBy: {
      id: String(populated.createdBy),
      name: (actor as { name?: string } | null)?.name ?? '',
    },
    createdAt: populated.createdAt?.toISOString?.(),
    updatedAt: populated.updatedAt?.toISOString?.(),
  };
}

/* ------------------------------------------------------------------
 *  Manual payments (admin-only, multiple per order)
 * ------------------------------------------------------------------ */

export async function listOrderPayments(
  orderId: string
): Promise<PublicOrderPayment[]> {
  const order = await Order.exists({ _id: orderId });
  if (!order) throw ApiError.notFound('Order not found');
  const docs = (await OrderPayment.find({ orderId })
    .sort({ createdAt: -1 })
    .lean()
    .exec()) as (IOrderPayment & { _id: unknown; createdBy: unknown; createdAt?: Date; updatedAt?: Date })[];
  if (docs.length === 0) return [];
  const userIds = Array.from(
    new Set(docs.map((d) => String(d.createdBy)))
  );
  const users = await User.find({ _id: { $in: userIds } })
    .select('name')
    .lean()
    .exec();
  const nameById = new Map(
    users.map((u) => [String(u._id), (u as { name?: string }).name ?? ''])
  );
  return docs.map((d) => ({
    id: String(d._id),
    orderId: String(d.orderId),
    amount: d.amount,
    note: d.note && d.note.length > 0 ? d.note : undefined,
    createdBy: {
      id: String(d.createdBy),
      name: nameById.get(String(d.createdBy)) ?? '',
    },
    createdAt: d.createdAt?.toISOString?.(),
    updatedAt: d.updatedAt?.toISOString?.(),
  }));
}

export interface RecordOrderPaymentResult {
  payment: PublicOrderPayment;
  order: PublicOrder;
}

export async function recordOrderPayment(
  orderId: string,
  body: { amount: number; note?: string },
  actorId: string
): Promise<RecordOrderPaymentResult> {
  const order = await Order.findById(orderId).exec();
  if (!order) throw ApiError.notFound('Order not found');

  const amount = Math.floor(Number(body.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw ApiError.badRequest('Amount must be a positive whole number');
  }

  const created = await OrderPayment.create({
    orderId,
    amount,
    note: body.note && body.note.trim().length > 0 ? body.note.trim() : '',
    createdBy: actorId,
  });

  // Recompute paidAmount from the payment log (not from the order's
  // previous paidAmount — that way deletes/refunds via future
  // tooling stay consistent).
  const sumAgg = await OrderPayment.aggregate<{ _id: null; total: number }>([
    { $match: { orderId: order._id } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]).exec();
  const paidAmount = sumAgg[0]?.total ?? 0;

  /**
   * Auto-flip payment status.
   *
   * The comparison uses the order's FROZEN payment terms, not a fixed
   * percentage and not the live PaymentMethod config:
   *
   *   - `paidAmount >= total` → the whole order is settled → 'paid'.
   *   - `paidAmount > 0` but less than the total → the money received
   *     still needs the admin to verify it → 'pending_verification'.
   *
   * With an advance configured, recording the ADVANCE amount alone lands
   * the order in 'pending_verification' — never 'paid'. The remaining
   * on-delivery amount is collected later, and only when the cumulative
   * `paidAmount` reaches the order total does the order become 'paid'.
   */
  const terms = getPaymentTerms(order);
  let nextStatus: PaymentStatus = order.paymentStatus;
  if (paidAmount >= terms.settlementTarget) {
    nextStatus = 'paid';
  } else if (paidAmount > 0 && order.paymentStatus === 'unpaid') {
    nextStatus = 'pending_verification';
  }

  const updated = (await Order.findOneAndUpdate(
    { _id: orderId },
    { $set: { paidAmount, paymentStatus: nextStatus } },
    { new: true }
  )
    .lean()
    .exec()) as OrderDoc | null;
  if (!updated) throw ApiError.notFound('Order not found');

  const actor = await User.findById(actorId).select('name').lean().exec();
  const populated = created as unknown as OrderPaymentDoc;
  const payment: PublicOrderPayment = {
    id: String(populated._id),
    orderId: String(populated.orderId),
    amount: populated.amount,
    note:
      populated.note && populated.note.length > 0 ? populated.note : undefined,
    createdBy: {
      id: String(populated.createdBy),
      name: (actor as { name?: string } | null)?.name ?? '',
    },
    createdAt: populated.createdAt?.toISOString?.(),
    updatedAt: populated.updatedAt?.toISOString?.(),
  };

  return { payment, order: await toPublicOrder(updated) };
}

/* ------------------------------------------------------------------
 *  Internal — hydrated doc lookups (used by the invoice endpoint).
 * ------------------------------------------------------------------ */

export async function getOrderDocById(id: string): Promise<OrderDoc> {
  const doc = (await Order.findById(id)
    .populate('customer', 'name phone email')
    .populate('paymentMethod')
    .lean()
    .exec()) as OrderDoc | null;
  if (!doc) throw ApiError.notFound('Order not found');
  return doc;
}

export async function getOrderDocByNumber(
  orderNumber: string
): Promise<OrderDoc> {
  const trimmed = orderNumber.trim();
  if (!trimmed) throw ApiError.badRequest('Order number is required');
  const doc = (await Order.findOne({ orderNumber: trimmed })
    .populate('customer', 'name phone email')
    .populate('paymentMethod')
    .lean()
    .exec()) as OrderDoc | null;
  if (!doc) throw ApiError.notFound('Order not found');
  return doc;
}

export async function listOrderPaymentsForOrderDoc(
  orderId: string
): Promise<PublicOrderPayment[]> {
  const docs = (await OrderPayment.find({ orderId })
    .sort({ createdAt: -1 })
    .lean()
    .exec()) as (IOrderPayment & { _id: unknown; createdBy: unknown; createdAt?: Date; updatedAt?: Date })[];
  if (docs.length === 0) return [];
  const userIds = Array.from(
    new Set(docs.map((d) => String(d.createdBy)))
  );
  const users = await User.find({ _id: { $in: userIds } })
    .select('name')
    .lean()
    .exec();
  const nameById = new Map(
    users.map((u) => [String(u._id), (u as { name?: string }).name ?? ''])
  );
  return docs.map((d) => ({
    id: String(d._id),
    orderId: String(d.orderId),
    amount: d.amount,
    note: d.note && d.note.length > 0 ? d.note : undefined,
    createdBy: {
      id: String(d.createdBy),
      name: nameById.get(String(d.createdBy)) ?? '',
    },
    createdAt: d.createdAt?.toISOString?.(),
    updatedAt: d.updatedAt?.toISOString?.(),
  }));
}

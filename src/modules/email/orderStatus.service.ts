import { env } from '../../config/env';
import { Order } from '../order/order.model';
import type { OrderDoc, OrderStatus } from '../order/order.interface';
import {
  buildOrderCancelledEmail,
  buildOrderShippedEmail,
  type OrderStatusEmailPayload,
} from './email.templates';
import { sendEmail } from './email.service';
import { getStoreAddress } from './storeAddress';

/**
 * The dispatch and cancellation emails.
 *
 * WHY THIS IS A SEPARATE FILE
 * ---------------------------
 * `orderConfirmation.service.ts` imports `getPaymentTerms` from
 * `order.service.ts`. If `order.service.ts` imported back into the
 * email module we would close the cycle
 * `order.service → email → order.service`, which resolves at
 * partially-initialised module scope and produces
 * `undefined is not a function` at the worst possible moment — the
 * first status change after a deploy.
 *
 * So this module imports ONLY the model, the interfaces, the
 * templates and the transport. It never touches `order.service.ts`.
 * The trigger lives in the controller, which already depends on both
 * sides and therefore closes no cycle.
 *
 * DESIGN RULES (the same ones the confirmation email follows)
 * -----------------------------------------------------------
 * 1. NEVER FAILS THE STATUS CHANGE. This module runs AFTER the
 *    transition is committed and swallows every error, so a provider
 *    outage can never undo a dispatch or a cancellation.
 *
 * 2. NEVER SENDS TWICE. The send is claimed atomically
 *    (`statusEmails.<kind>.sentAt`) BEFORE the email goes out, so a
 *    retried request or a concurrent trigger cannot double-send.
 *
 * 3. ONLY FOR ONLINE ORDERS. An admin-created (`manual`) order has no
 *    customer who placed it, so there is nobody to notify.
 *
 * 4. ONLY WHEN THERE IS A RECIPIENT. Guest email is OPTIONAL — a
 *    guest who did not supply one simply gets no notification, and
 *    the status change still succeeds.
 *
 * 5. RELEASES THE CLAIM ON FAILURE, so a transient provider problem
 *    never permanently marks an order as "notified" and never blocks
 *    a retry.
 */

/**
 * The statuses that notify the customer.
 *
 * `returned` is deliberately NOT here — it is a different terminal
 * state from `cancelled`, and a return is a post-delivery event the
 * customer initiates rather than something the shop announces.
 */
export type OrderStatusEmailKind = 'shipped' | 'cancelled';

export interface OrderStatusEmailResult {
  /** Whether an email was actually sent. */
  sent: boolean;
  /** Why it was not sent — for logging and for the test suite. */
  reason?:
    | 'sent'
    | 'manual-order'
    | 'no-recipient'
    | 'not-a-notified-status'
    | 'already-sent'
    | 'provider-error';
  /** The provider's message id, when the send succeeded. */
  id?: string;
  /** The provider's error message, when the send failed. */
  error?: string;
}

/**
 * Build the tracking URL for an order.
 *
 * GUEST orders carry a high-entropy `publicToken`, so the emailed link
 * is `/track/<token>` — a capability that cannot be enumerated.
 * REGISTERED orders keep their existing route, because the customer
 * can already see their orders while signed in.
 *
 * The base URL comes from `env.frontendUrl` — never a hardcoded
 * deployment hostname.
 */
function buildTrackingUrl(order: {
  publicToken?: string | null;
  orderNumber: string;
}): string | null {
  const base = (env.frontendUrl ?? '').replace(/\/+$/, '');
  if (!base) return null;
  if (order.publicToken) return `${base}/track/${order.publicToken}`;
  return `${base}/order-confirmed/${encodeURIComponent(order.orderNumber)}`;
}

/**
 * Work out who to send to, and what to call them.
 *
 * - A registered customer's address comes from their account.
 * - A guest's address comes from the order's own `guestInfo` snapshot.
 * - A guest who did not supply an email gets nothing.
 *
 * Duplicated from `orderConfirmation.service.ts` on purpose: sharing
 * it would mean importing that file, which imports `order.service.ts`
 * — the cycle this module exists to avoid.
 */
function resolveRecipient(order: OrderDoc): {
  email: string | null;
  name: string;
} {
  const guest = order.guestInfo;
  const customer = order.customer as unknown as
    | { name?: string; email?: string | null }
    | undefined;

  if (guest) {
    const email = guest.email?.trim() || null;
    return { email, name: guest.name?.trim() || 'Customer' };
  }

  const email = customer?.email?.trim() || null;
  return { email, name: customer?.name?.trim() || 'Customer' };
}

/**
 * Assemble the email payload from the order document.
 *
 * Everything is read from the order's OWN immutable data — the items,
 * the totals, the address and the payment record. Nothing is
 * recomputed from live config.
 */
export function buildOrderStatusEmailPayload(
  order: OrderDoc
): { email: string; payload: OrderStatusEmailPayload } | null {
  const { email, name } = resolveRecipient(order);
  if (!email) return null;

  /**
   * The line items. Only the product lines are emailed — a combo is
   * sold as a single product, and expanding it into its components
   * would confuse the customer rather than help them.
   */
  const items = (order.items ?? []).map((item) => ({
    name: item.productSnapshot?.name ?? 'Product',
    size: item.size,
    quantity: item.quantity ?? 1,
    unitPrice: item.unitPrice ?? 0,
    totalPrice: item.totalPrice ?? 0,
    /** The bottle the line ships in, from the order's snapshot. */
    atomizer: item.atomizer
      ? {
          name: item.atomizer.name,
          size: item.atomizer.size ?? '',
          additionalPrice: item.atomizer.additionalPrice ?? 0,
        }
      : null,
  }));

  const comboLines = (order.combos ?? []).map((combo) => ({
    name: combo.name ?? 'Combo',
    size: 'combo',
    quantity: combo.quantity ?? 1,
    unitPrice: combo.unitPrice ?? 0,
    totalPrice: combo.totalPrice ?? 0,
  }));

  const address = order.shippingAddress;

  return {
    email,
    payload: {
      customerName: name,
      orderNumber: order.orderNumber,
      orderDate: order.createdAt ?? new Date(),
      items: [...items, ...comboLines],
      total: order.total ?? 0,
      deliveryAddress: {
        name,
        phone: order.guestInfo?.phone ?? null,
        area: address?.area ?? null,
        district: address?.district ?? null,
        address: address?.address ?? null,
      },
      trackingUrl: buildTrackingUrl(order),
      reason: null,
      paidAmount: order.paidAmount ?? 0,
      paymentStatus: order.paymentStatus ?? null,
    },
  };
}

/**
 * Send the dispatch / cancellation email for an order.
 *
 * @param orderId The order to email about.
 * @param kind    Which notification this is.
 * @param options The admin's reason — only meaningful for `cancelled`.
 */
export async function sendOrderStatusEmail(
  orderId: string,
  kind: OrderStatusEmailKind,
  options?: { reason?: string | null }
): Promise<OrderStatusEmailResult> {
  try {
    /**
     * (1) Load the order — WITH THE CUSTOMER POPULATED.
     *
     * `customer` is stored as an ObjectId. Without `.populate()` the
     * field is just an id, and `resolveRecipient` would read
     * `customer.email` off a string — `undefined` — and conclude that
     * a registered customer has no address.
     */
    const order = (await Order.findById(orderId)
      .populate('customer', 'name email phone')
      .lean()
      .exec()) as OrderDoc | null;
    if (!order) return { sent: false, reason: 'no-recipient' };

    /* (2) Admin-created orders have no customer to notify. */
    if (order.orderSource !== 'online') {
      return { sent: false, reason: 'manual-order' };
    }

    /* (3) No recipient → nothing to do. Guest email is optional. */
    const resolved = buildOrderStatusEmailPayload(order);
    if (!resolved) return { sent: false, reason: 'no-recipient' };
    const { email, payload } = resolved;

    /**
     * The store's address for the email header — the admin's
     * `settings.contactAddress`, the same value the storefront footer
     * shows. Read here rather than inside `buildOrderStatusEmailPayload`
     * so that builder stays a pure, synchronous function.
     *
     * `getStoreAddress` never throws: if the settings read fails, the
     * email still goes out with the built-in fallback address.
     */
    payload.storeAddress = await getStoreAddress();

    /* (4) CLAIM THE SEND.
     *
     * The filter requires `sentAt` to still be null, so exactly one
     * caller can ever win the claim. Everyone else gets `null` back
     * and skips the send. The claim is taken BEFORE the email goes
     * out so two concurrent triggers cannot both send.
     *
     * A legacy order — created before this feature existed — has no
     * `statusEmails` field at all. MongoDB's `{a.b: null}` filter
     * matches a missing path as well as an explicit null, so those
     * orders are claimable too.
     */
    const claimPath = `statusEmails.${kind}.sentAt`;
    const errorPath = `statusEmails.${kind}.error`;
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, [claimPath]: null },
      { $set: { [claimPath]: new Date(), [errorPath]: null } },
      { new: true }
    )
      .lean()
      .exec();
    if (!claimed) return { sent: false, reason: 'already-sent' };

    /**
     * The claim value that was actually written, read back from the
     * claimed document.
     *
     * The release below matches on it so that it only clears ITS OWN
     * claim — a second trigger that somehow won a fresh claim in the
     * meantime must not have that claim wiped by our failure.
     */
    const claimedAt = claimed.statusEmails?.[kind]?.sentAt ?? null;

    /* (5) Send. The transport never throws, but a template bug could —
     * and it must still not break the status change, which is already
     * saved. */
    const message =
      kind === 'shipped'
        ? buildOrderShippedEmail(payload)
        : buildOrderCancelledEmail({
            ...payload,
            reason: options?.reason ?? null,
          });

    const result = await sendEmail({
      to: email,
      subject: message.subject,
      html: message.html,
      text: message.text,
    });

    if (!result.sent) {
      console.error(
        `[email] Order ${kind} notice for ${order.orderNumber} was not delivered:`,
        result.error ?? 'unknown error'
      );
      /**
       * RELEASE THE CLAIM.
       *
       * The claim exists to stop a DOUBLE send, not to freeze the
       * state after a failure. Keeping it after a failed send made a
       * transient provider problem permanent: the order stayed
       * stamped as "notified" even though nothing was delivered, and
       * no retry could ever happen. Clearing it puts the order back
       * into a retryable state and records the reason for the admin.
       */
      await Order.updateOne(
        { _id: order._id, [claimPath]: claimedAt },
        {
          $set: {
            [claimPath]: null,
            [errorPath]: result.error ?? 'Unknown error',
          },
        }
      ).exec();

      return { sent: false, reason: 'provider-error', error: result.error };
    }

    return { sent: true, reason: 'sent', id: result.id };
  } catch (err) {
    /**
     * A template or data bug must never surface as a failed status
     * change. The transition is already committed at this point.
     */
    console.error(
      `[email] Order ${kind} notice failed unexpectedly:`,
      err instanceof Error ? err.message : 'Unknown error'
    );
    return { sent: false, reason: 'provider-error' };
  }
}

/**
 * Send whichever email the order's NEW status calls for.
 *
 * The controller calls this after a successful transition, with the
 * status the order ENDED UP in (not the requested one). That single
 * decision point covers BOTH admin paths — `PATCH /:id/status` and
 * `POST /:id/cancel` — so neither can produce two emails, and a
 * status that does not notify (`delivered`, `returned`) produces none.
 */
export async function dispatchOrderStatusEmail(
  orderId: string,
  nextStatus: OrderStatus,
  options?: { reason?: string | null }
): Promise<OrderStatusEmailResult> {
  if (nextStatus !== 'shipped' && nextStatus !== 'cancelled') {
    return { sent: false, reason: 'not-a-notified-status' };
  }
  return sendOrderStatusEmail(orderId, nextStatus, options);
}

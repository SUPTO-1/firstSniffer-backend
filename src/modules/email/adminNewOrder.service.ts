import { env } from '../../config/env';
import { Order } from '../order/order.model';
import type { OrderDoc } from '../order/order.interface';
import { getPaymentTerms } from '../order/order.service';
import {
  buildAdminNewOrderEmail,
  type AdminNewOrderEmailPayload,
} from './email.templates';
import { sendEmail } from './email.service';
import { getStoreAddress } from './storeAddress';

/**
 * THE NEW-ORDER NOTIFICATION TO THE STORE.
 *
 * WHY THIS IS A SEPARATE FILE
 * ---------------------------
 * `orderConfirmation.service.ts` imports `getPaymentTerms` from
 * `order.service.ts`. Importing back the other way would close the cycle
 * `order.service → email → order.service`, which resolves at
 * partially-initialised module scope and produces
 * `undefined is not a function` at the worst possible moment — the first
 * order after a deploy.
 *
 * So this module imports ONLY the model, the interfaces, the templates
 * and the transport. It never touches `order.service.ts` beyond the one
 * `getPaymentTerms` call, which is a plain function read of the frozen
 * snapshot. The trigger lives in the controller, which already depends on
 * both sides and therefore closes no cycle.
 *
 * DESIGN RULES (the same ones the confirmation email follows)
 * -----------------------------------------------------------
 * 1. NEVER FAILS THE ORDER. This module runs AFTER the order has been
 *    committed and the stock deducted. It swallows every error, so a
 *    provider outage can never roll back a successful purchase.
 *
 * 2. NEVER SENDS TWICE. The send is claimed atomically on the order
 *    (`adminNotificationSentAt`) BEFORE the email goes out, so a retried
 *    request or a concurrent trigger cannot double-send.
 *
 * 3. RELEASES THE CLAIM ON FAILURE, so a transient provider problem
 *    never permanently marks an order as "notified" and never blocks a
 *    retry.
 *
 * 4. NOT FOR MANUAL ORDERS. An admin-created order was placed by the
 *    admin themselves — they already know about it. Only a CUSTOMER
 *    order is news.
 */

/**
 * WHERE THE NOTIFICATION GOES.
 *
 * The store's own address, so the owner hears about every order the
 * moment it lands. It is a constant rather than a setting because it is
 * the shop's identity, not a configurable preference — and because a
 * misconfigured setting that pointed the alert at nobody would be
 * invisible until a customer waited hours for a reply.
 *
 * Overridable through `ADMIN_NOTIFICATION_EMAIL` for a store that wants
 * the alert somewhere else (a second owner, a shared inbox), but the
 * default is the address the shop actually uses.
 */
const DEFAULT_ADMIN_EMAIL = 'firstsniffer@gmail.com';

export function getAdminNotificationEmail(): string {
  const configured = process.env.ADMIN_NOTIFICATION_EMAIL?.trim();
  return configured || DEFAULT_ADMIN_EMAIL;
}

export interface AdminNewOrderResult {
  /** Whether an email was actually sent. */
  sent: boolean;
  /** Why it was not sent — for logging and for the test suite. */
  reason?:
    | 'sent'
    | 'manual-order'
    | 'already-sent'
    | 'provider-error'
    | 'no-recipient';
  /** The provider's message id, when the send succeeded. */
  id?: string;
  /** The provider's error message, when the send failed. */
  error?: string;
}

/**
 * Build the link to the order in the admin dashboard.
 *
 * The base URL comes from `env.frontendUrl` — never a hardcoded
 * deployment hostname.
 */
function buildAdminOrderUrl(orderNumber: string): string | null {
  const base = (env.frontendUrl ?? '').replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/admin/orders`;
}

/**
 * Assemble the payload from the order document.
 *
 * Everything is read from the order's own immutable data — the items,
 * the totals, the address and the payment snapshot. Nothing is recomputed
 * from live config.
 */
export function buildAdminOrderEmailPayload(
  order: OrderDoc
): AdminNewOrderEmailPayload {
  const snapshot = order.paymentSnapshot;
  const terms = getPaymentTerms(order);

  const customer = order.customer as unknown as
    | { name?: string; email?: string | null; phone?: string | null }
    | undefined;
  const guest = order.guestInfo;

  const customerName =
    guest?.name?.trim() || customer?.name?.trim() || 'Customer';
  const customerPhone =
    guest?.phone?.trim() || customer?.phone?.trim() || null;
  const customerEmail =
    guest?.email?.trim() || customer?.email?.trim() || null;

  /**
   * The line items. Only the product lines are listed — a combo is sold
   * as a single product, and expanding it into its components would
   * bury the thing the owner actually has to pick and pack.
   */
  const items = (order.items ?? []).map((item) => ({
    name: item.productSnapshot?.name ?? 'Product',
    size: item.size,
    quantity: item.quantity ?? 1,
    unitPrice: item.unitPrice ?? 0,
    totalPrice: item.totalPrice ?? 0,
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
    orderNumber: order.orderNumber,
    invoiceNumber: order.invoiceNumber ?? null,
    orderDate: order.createdAt ?? new Date(),
    customerName,
    customerPhone,
    customerEmail,
    isGuest: Boolean(guest),
    items: [...items, ...comboLines],
    subtotal: order.subtotal ?? 0,
    discount: order.discount ?? 0,
    couponCode: order.couponCode ?? null,
    shippingCharge: order.shippingCharge ?? 0,
    total: order.total ?? 0,
    paymentMethodName: snapshot?.methodName ?? null,
    paymentMethodType: snapshot?.methodType ?? null,
    advanceRequired: terms.advanceRequired,
    advancePercent: snapshot?.advancePercent ?? 0,
    advanceAmount: terms.advanceAmount,
    remainingOnDelivery: terms.remainingOnDelivery,
    payFullAmount: snapshot?.payFullAmount === true,
    advanceOptionName: snapshot?.advanceOptionName ?? null,
    senderMobile: order.paymentDetails?.senderMobile ?? null,
    transactionId: order.paymentDetails?.transactionId ?? null,
    deliveryAddress: {
      name: customerName,
      phone: customerPhone,
      area: address?.area ?? null,
      district: address?.district ?? null,
      address: address?.address ?? null,
    },
    adminOrderUrl: buildAdminOrderUrl(order.orderNumber),
  };
}

/**
 * Send the new-order notification to the store.
 *
 * @param orderId The order to notify about.
 */
export async function sendAdminNewOrderEmail(
  orderId: string
): Promise<AdminNewOrderResult> {
  try {
    const order = (await Order.findById(orderId).lean().exec()) as
      | OrderDoc
      | null;
    if (!order) return { sent: false, reason: 'no-recipient' };

    /* (1) An admin-created order is not news — the admin placed it. */
    if (order.orderSource !== 'online') {
      return { sent: false, reason: 'manual-order' };
    }

    const to = getAdminNotificationEmail();
    if (!to) return { sent: false, reason: 'no-recipient' };

    const payload = buildAdminOrderEmailPayload(order);
    payload.storeAddress = await getStoreAddress();

    /**
     * (2) CLAIM THE SEND.
     *
     * The filter requires `adminNotificationSentAt` to still be null, so
     * exactly one caller can ever win the claim. Everyone else gets
     * `null` back and skips the send. The claim is taken BEFORE the
     * email goes out so two concurrent triggers cannot both send.
     */
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, adminNotificationSentAt: null },
      {
        $set: {
          adminNotificationSentAt: new Date(),
          adminNotificationError: null,
        },
      },
      { new: true }
    )
      .lean()
      .exec();
    if (!claimed) return { sent: false, reason: 'already-sent' };

    /* (3) Send. The transport never throws, but a template bug could —
     * and it must still not break the order, which is already saved. */
    const message = buildAdminNewOrderEmail(payload);
    const result = await sendEmail({
      to,
      subject: message.subject,
      html: message.html,
      text: message.text,
    });

    if (!result.sent) {
      console.error(
        `[email] Admin new-order notification for ${order.orderNumber} was not delivered:`,
        result.error ?? 'unknown error'
      );
      /**
       * RELEASE THE CLAIM.
       *
       * The claim is taken before the send so that two concurrent
       * triggers cannot both deliver. But keeping it after a FAILED send
       * made it permanent: the order stayed stamped as "notified" even
       * though nothing was delivered, so no retry could ever happen and
       * the shop never heard about the order.
       */
      await Order.updateOne(
        { _id: order._id, adminNotificationSentAt: claimed.adminNotificationSentAt },
        {
          $set: {
            adminNotificationSentAt: null,
            adminNotificationError: result.error ?? 'Unknown error',
          },
        }
      ).exec();

      return { sent: false, reason: 'provider-error', error: result.error };
    }

    return { sent: true, reason: 'sent', id: result.id };
  } catch (err) {
    /**
     * A template or data bug must never surface as a failed order. The
     * order is already committed at this point; the customer keeps their
     * goods and the admin can still see the order in the dashboard.
     */
    console.error(
      '[email] Admin new-order notification failed unexpectedly:',
      err instanceof Error ? err.message : 'Unknown error'
    );
    return { sent: false, reason: 'provider-error' };
  }
}

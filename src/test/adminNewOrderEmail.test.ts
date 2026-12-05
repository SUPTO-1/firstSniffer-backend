import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Product } from '../modules/product/product.model';
import { Order } from '../modules/order/order.model';
import { User } from '../modules/user/user.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import { PaymentMethod } from '../modules/paymentMethod/paymentMethod.model';
import { updateSettings } from '../modules/settings/settings.service';
import { createOrder } from '../modules/order/order.service';
import type { OrderDoc } from '../modules/order/order.interface';
import {
  buildAdminOrderEmailPayload,
  getAdminNotificationEmail,
  sendAdminNewOrderEmail,
} from '../modules/email/adminNewOrder.service';
import {
  setEmailTransportOverride,
  getSentMessages,
} from '../modules/email/email.service';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  seedAtomizers,
  seedTaxonomy,
  line,
  type TaxonomyFixture,
} from './harness';

/**
 * The new-order notification to the STORE.
 *
 * The three properties that matter:
 *
 *   1. THE STORE IS TOLD. The customer gets a confirmation; the shop
 *      owner gets an "a new order has come in" alert. Without it, an
 *      order only surfaces when the owner happens to open the dashboard.
 *   2. A PROVIDER FAILURE MUST NEVER FAIL THE ORDER. The alert is sent
 *      after the order is committed.
 *   3. THE ALERT MUST NEVER BE SENT TWICE. The send is claimed
 *      atomically on the order before the email goes out.
 */

let tax: TaxonomyFixture;

let PRODUCT_ID: string;
let CUSTOMER_ID: string;
let ADMIN_ID: string;
let METHOD_ID: string;

const GUEST_INFO = {
  name: 'Guest Shopper',
  phone: '01799999999',
  email: 'guest@example.com',
  label: 'Home',
  district: 'Chattogram',
  area: 'Gulshan',
  address: 'House 9, Road 9, Block C',
};

const SHIPPING = {
  label: 'Home',
  district: 'Chattogram',
  area: 'Chulal',
  address: 'House 12, Road 7',
};

beforeAll(async () => {
  await connectTestDb();
});

afterAll(async () => {
  setEmailTransportOverride(null);
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  resetRateLimitBuckets();

  /**
   * The stub records the messages it is handed, so the tests can assert
   * on the RECIPIENT and the CONTENT — not just on the fact that a send
   * happened.
   */
  setEmailTransportOverride({ sent: true, id: 'test-message-id' });

  tax = await seedTaxonomy();
  await seedAtomizers();

  const product = await Product.create({
    name: 'Dior Sauvage',
    slug: 'dior-sauvage',
    brand: tax.brands.Dior,
    genres: [],
    notes: { top: [], middle: [], base: [] },
    seasons: [],
    occasions: [],
    weathers: [],
    times: [],
    description: '',
    gender: 'unisex',
    aliases: [],
    isActive: true,
    images: [{ url: 'https://img.test/s.png', fileId: 'file_s' }],
    variants: [
      { size: '3ml', price: 250, isActive: true },
      { size: '10ml', price: 770, isActive: true },
      { size: '30ml', price: 1250, isActive: true },
    ],
    safetyBufferMl: 0,
    lowStockThresholdMl: 30,
  });
  PRODUCT_ID = String(product._id);

  await InventoryBatch.create({
    product: product._id,
    productName: 'Dior Sauvage',
    sourceBottleSizeMl: 100,
    quantity: 4,
    totalMl: 400,
    remainingMl: 400,
    purchaseCost: 15000,
    purchaseDate: new Date(),
    supplier: 'Test',
    notes: '',
    isActive: true,
  });

  const customer = await User.create({
    name: 'Registered Customer',
    email: 'cust@example.com',
    phone: '01700000000',
    password: 'hashed-placeholder',
    role: 'customer',
    isGuest: false,
    isActive: true,
    addresses: [],
  });
  CUSTOMER_ID = String(customer._id);

  const admin = await User.create({
    name: 'Test Admin',
    email: 'admin@example.com',
    phone: '01800000000',
    password: 'hashed-placeholder',
    role: 'admin',
    isGuest: false,
    isActive: true,
    addresses: [],
  });
  ADMIN_ID = String(admin._id);

  const method = await PaymentMethod.create({
    name: 'bKash',
    type: 'bkash',
    accountNumber: '01700000000',
    accountName: 'First Sniffer',
    instructions: ['Send to the personal number', 'Share the TrxID'],
    displayOrder: 0,
    isActive: true,
  });
  METHOD_ID = String(method._id);

  await updateSettings({
    advancePaymentRequired: true,
    advancePaymentPercent: 30,
  });
});

async function loadExistingOrder(id: string): Promise<OrderDoc> {
  const order = (await Order.findById(id).lean().exec()) as OrderDoc | null;
  if (!order) throw new Error(`Expected order ${id} to exist`);
  return order;
}

/* ==================================================================
 *  Where the alert goes
 * ================================================================== */

describe('Where the new-order alert goes', () => {
  it('defaults to the store address', () => {
    expect(getAdminNotificationEmail()).toBe('firstsniffer@gmail.com');
  });

  it('is sent TO the store, not to the customer', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const result = await sendAdminNewOrderEmail(order.id);
    expect(result.sent).toBe(true);
    expect(result.reason).toBe('sent');

    const messages = getSentMessages();
    expect(messages.length).toBeGreaterThan(0);
    /* The customer's own address must NOT be the alert recipient. */
    expect(messages[messages.length - 1].to).toBe('firstsniffer@gmail.com');
  });

  it('fires for a REGISTERED customer too', async () => {
    const order = await createOrder({
      customer: CUSTOMER_ID,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const result = await sendAdminNewOrderEmail(order.id);
    expect(result.sent).toBe(true);
  });

  it('SKIPS an admin-created (manual) order — the admin already knows', async () => {
    const order = await createOrder({
      customer: CUSTOMER_ID,
      orderSource: 'manual',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const result = await sendAdminNewOrderEmail(order.id);
    expect(result.sent).toBe(false);
    expect(result.reason).toBe('manual-order');
  });
});

/* ==================================================================
 *  What the alert says
 * ================================================================== */

describe('What the new-order alert says', () => {
  it('names the order, the customer and the total', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 2)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const payload = buildAdminOrderEmailPayload(
      await loadExistingOrder(order.id)
    );

    expect(payload.orderNumber).toBeTruthy();
    expect(payload.customerName).toBe('Guest Shopper');
    expect(payload.customerPhone).toBe('01799999999');
    expect(payload.customerEmail).toBe('guest@example.com');
    expect(payload.isGuest).toBe(true);
    expect(payload.total).toBeGreaterThan(0);
    /* Two bottles of 10ml — the line must say so. */
    expect(payload.items[0].quantity).toBe(2);
    expect(payload.deliveryAddress.district).toBe('Chattogram');
    expect(payload.deliveryAddress.address).toBe('House 12, Road 7');
  });

  it('says how much is DUE NOW, so the shop can check the payment', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const payload = buildAdminOrderEmailPayload(
      await loadExistingOrder(order.id)
    );

    expect(payload.advanceRequired).toBe(true);
    expect(payload.advancePercent).toBe(30);
    expect(payload.advanceAmount).toBeGreaterThan(0);
    expect(payload.remainingOnDelivery).toBeGreaterThan(0);
    /* The advance plus the remainder must be the total. */
    expect(payload.advanceAmount + payload.remainingOnDelivery).toBe(
      payload.total
    );
  });

  it('carries the payment evidence the shop has to verify', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
      paymentDetails: { senderMobile: '01799999999', transactionId: 'TRX123' },
    }, ADMIN_ID);

    const payload = buildAdminOrderEmailPayload(
      await loadExistingOrder(order.id)
    );

    expect(payload.senderMobile).toBe('01799999999');
    expect(payload.transactionId).toBe('TRX123');
  });

  it('builds an HTML and a text body', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    await sendAdminNewOrderEmail(order.id);

    const message = getSentMessages()[getSentMessages().length - 1];
    expect(message.subject).toContain('New order');
    expect(message.subject).toContain('FS-');
    expect(message.html).toContain('New order received');
    expect(message.html).toContain('Guest Shopper');
    expect(message.text).toContain('NEW ORDER');
    expect(message.text).toContain('Guest Shopper');
  });
});

/* ==================================================================
 *  The guarantees
 * ================================================================== */

describe('The guarantees', () => {
  it('NEVER sends twice', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const first = await sendAdminNewOrderEmail(order.id);
    const second = await sendAdminNewOrderEmail(order.id);

    expect(first.sent).toBe(true);
    expect(second.sent).toBe(false);
    expect(second.reason).toBe('already-sent');
  });

  it('sends exactly ONCE under concurrent triggers', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => sendAdminNewOrderEmail(order.id))
    );

    const sent = results.filter((r) => r.sent);
    expect(sent.length).toBe(1);
    expect(
      results.filter((r) => r.reason === 'already-sent').length
    ).toBe(7);
  });

  it('RELEASES the claim when the provider rejects the message', async () => {
    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    setEmailTransportOverride({ sent: false, error: 'Quota exhausted' });
    const failed = await sendAdminNewOrderEmail(order.id);

    expect(failed.sent).toBe(false);
    expect(failed.reason).toBe('provider-error');

    /* The order must NOT stay stamped as "notified" — otherwise the
     * shop would never hear about this order, and no retry could ever
     * happen. */
    const stored = await loadExistingOrder(order.id);
    expect(stored.adminNotificationSentAt).toBeNull();
    expect(stored.adminNotificationError).toBe('Quota exhausted');

    /* And a retry must work. */
    setEmailTransportOverride({ sent: true, id: 'test-message-id' });
    const retried = await sendAdminNewOrderEmail(order.id);
    expect(retried.sent).toBe(true);
  });

  it('does NOT fail the order when the provider is down', async () => {
    setEmailTransportOverride({ sent: false, error: 'Provider down' });

    const order = await createOrder({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      shippingAddress: SHIPPING,
      paymentMethod: METHOD_ID,
    }, ADMIN_ID);

    /* The order exists and the stock was deducted — the alert failing
     * must not undo the purchase. */
    const stored = await loadExistingOrder(order.id);
    expect(stored.orderStatus).toBe('pending');
    expect(stored.items.length).toBe(1);
  });
});

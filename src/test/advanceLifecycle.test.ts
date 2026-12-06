import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { Product } from '../modules/product/product.model';
import { Order } from '../modules/order/order.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import { PaymentMethod } from '../modules/paymentMethod/paymentMethod.model';
import { Settings } from '../modules/settings/settings.model';
import { User } from '../modules/user/user.model';
import {
  createOrder,
  getPaymentTerms,
  recordOrderPayment,
  updatePaymentStatus,
} from '../modules/order/order.service';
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
 * THE ADVANCE LIFECYCLE — end to end.
 *
 * This pins down the behaviour the store owner asked about:
 *
 *   1. The customer is quoted a 30% advance and pays it.
 *   2. The admin RECORDS that payment.
 *   3. What state does the order land in, and what does the admin have
 *      to do next?
 *
 * The rule under test: recording the ADVANCE must NOT settle the order.
 * Only money that has actually been RECEIVED counts, and the order is
 * fully paid when the RECEIVED total reaches the order total — not when
 * the advance is verified.
 */

let tax: TaxonomyFixture;
let PRODUCT_ID: string;
let ATOMIZER_ID: string;
let ADMIN_ID = '';

const PRICE_30ML = 1250;

const GUEST_INFO = {
  name: 'Tahsin Rahman',
  phone: '01983765879',
  email: 't@example.com',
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
  await disconnectTestDb();
});

/**
 * Every test gets a clean database, so the taxonomy, the product, the
 * stock and the payment method are all seeded per test — `clearTestDb`
 * in `beforeEach` wipes whatever `beforeAll` created.
 */
beforeEach(async () => {
  await clearTestDb();

  tax = await seedTaxonomy();
  const atomizers = await seedAtomizers();
  ATOMIZER_ID = String(atomizers.universal);

  // The actor id must be a real ObjectId — the inventory log references
  // it, and a bare string fails the cast.
  const admin = await User.create({
    name: 'Store Admin',
    email: 'admin@test.local',
    password: 'hashed-password-placeholder',
    role: 'admin',
  });
  ADMIN_ID = String(admin._id);

  const product = await Product.create({
    name: 'Advance Lifecycle Product',
    brand: tax.brands.Dior,
    genres: [],
    notes: { top: [], middle: [], base: [] },
    seasons: [],
    occasions: [],
    weathers: [],
    times: [],
    description: '',
    images: [{ url: 'https://img.test/p.png', fileId: 'file_p' }],
    variants: [{ size: '30ml', price: PRICE_30ML, isActive: true }],
  });
  PRODUCT_ID = String(product._id);

  await InventoryBatch.create({
    product: product._id,
    productName: 'Advance Lifecycle Product',
    sourceBottleSizeMl: 100,
    quantity: 1,
    totalMl: 100,
    remainingMl: 100,
    purchaseCost: 100,
    purchaseDate: new Date(),
    supplier: '',
    notes: '',
    isActive: true,
  });

  // The legacy store-wide rule: 30% advance. This is the fallback the
  // resolver reaches when no advance OPTION is configured.
  await Settings.updateOne(
    { _id: 'global' },
    { $set: { advancePaymentRequired: true, advancePaymentPercent: 30 } },
    { upsert: true }
  );

  await PaymentMethod.create({
    name: 'bKash',
    type: 'bkash',
    accountNumber: '01700000000',
    accountName: 'First Sniffer',
    instructions: ['Send the advance to the number above.'],
    displayOrder: 1,
    isActive: true,
  });
});

async function makeOrder() {
  const method = await PaymentMethod.findOne().lean().exec();
  const order = await createOrder({
    guestInfo: GUEST_INFO,
    orderSource: 'online',
    items: [line(PRODUCT_ID, '30ml', 1, ATOMIZER_ID)],
    shippingAddress: SHIPPING,
    paymentMethod: String(method!._id),
  } as never, ADMIN_ID);
  return order;
}

describe('advance payment lifecycle', () => {
  it('records the advance WITHOUT settling the order', async () => {
    const order = await makeOrder();

    const terms = getPaymentTerms(order as never);
    expect(terms.advanceRequired).toBe(true);
    expect(order.paymentSnapshot?.advancePercent).toBe(30);
    expect(terms.advanceAmount).toBe(Math.round(order.total * 0.3));
    expect(terms.remainingOnDelivery).toBe(order.total - terms.advanceAmount);
    expect(terms.settlementTarget).toBe(order.total);

    // The admin records the advance the customer sent.
    const afterAdvance = await recordOrderPayment(
      order.id,
      { amount: terms.advanceAmount, note: 'bKash advance' },
      ADMIN_ID
    );

    // It is recorded, and the money is counted.
    expect(afterAdvance.order.paidAmount).toBe(terms.advanceAmount);

    // BUT the order is NOT paid — it is awaiting verification.
    expect(afterAdvance.order.paymentStatus).toBe('pending_verification');
    expect(afterAdvance.order.paymentStatus).not.toBe('paid');

    // The balance still owed is the remainder.
    const stillOwed = order.total - afterAdvance.order.paidAmount;
    expect(stillOwed).toBe(terms.remainingOnDelivery);
    expect(stillOwed).toBeGreaterThan(0);
  });

  it('settles only when the FULL amount has been received', async () => {
    const order = await makeOrder();
    const terms = getPaymentTerms(order as never);

    await recordOrderPayment(
      order.id,
      { amount: terms.advanceAmount, note: 'advance' },
      ADMIN_ID
    );
    const final = await recordOrderPayment(
      order.id,
      { amount: terms.remainingOnDelivery, note: 'balance on delivery' },
      ADMIN_ID
    );

    expect(final.order.paidAmount).toBe(order.total);
    expect(final.order.paymentStatus).toBe('paid');
  });

  it('flipping to paid manually SETS paidAmount to the full total', async () => {
    const order = await makeOrder();
    const terms = getPaymentTerms(order as never);

    await recordOrderPayment(
      order.id,
      { amount: terms.advanceAmount, note: 'advance' },
      ADMIN_ID
    );

    // The admin uses "Mark as paid" without recording the balance.
    const flipped = await updatePaymentStatus(order.id, 'paid' as never);

    // The order is settled in FULL — paidAmount is forced to the total.
    expect(flipped.paymentStatus).toBe('paid');
    expect(flipped.paidAmount).toBe(order.total);

    // So the invoice shows no balance, even though only the advance was
    // actually received. This is the trap the store owner is asking about.
    const doc = await Order.findById(order.id).lean().exec();
    expect(doc!.paidAmount).toBe(order.total);
  });
});

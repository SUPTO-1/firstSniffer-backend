import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../app';
import { Product } from '../modules/product/product.model';
import { Order } from '../modules/order/order.model';
import { User } from '../modules/user/user.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import { PaymentMethod } from '../modules/paymentMethod/paymentMethod.model';
import { AdvanceOption } from '../modules/advanceOption/advanceOption.model';
import { ensureDefaultAdvanceOptions } from '../modules/advanceOption/advanceOption.service';
import {
  createOrder,
  getPaymentTerms,
  updateOrderDetails,
} from '../modules/order/order.service';
import { updateSettings } from '../modules/settings/settings.service';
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
 * Configurable advance-payment options.
 *
 * THE FEATURE: the store used to have exactly ONE advance rule, stored
 * in Settings. The admin now configures SEVERAL options — "30% advance"
 * AND "pay the full amount" — and the customer picks one at checkout.
 *
 * THE THREE THINGS THIS SUITE PINS
 *
 *   1. THE SERVER IS AUTHORITATIVE. The client sends only an option
 *      id. An unknown id is a 400, an inactive id is a 400, and a
 *      tampered percentage/amount in the body is a 400 (the schema is
 *      `.strict()`).
 *
 *   2. THE LEGACY SETTINGS RULE IS THE FALLBACK. A store that charges
 *      30% today must keep charging exactly 30% after the deploy. If
 *      the new collection is empty, the legacy rule applies — the
 *      resolver must NEVER seed, or the fallback would be unreachable.
 *
 *   3. A 0% OPTION MEANS "PAY THE FULL AMOUNT", NOT "NO ADVANCE".
 *      The two read identically unless something separates them, which
 *      is what the `payFullAmount` snapshot flag does.
 */

let app: ReturnType<typeof createApp>;
let tax: TaxonomyFixture;

let PRODUCT_ID: string;
let ATOMIZER_ID: string;
let ADMIN_ID: string;
let adminToken: string;

/** The 30ml decant costs ৳1,250 — a round base for percentage maths. */
const PRICE_30ML = 1250;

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
  app = createApp();
});

afterAll(async () => {
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  tax = await seedTaxonomy();
  ATOMIZER_ID = String((await seedAtomizers()).universal);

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
      { size: '5ml', price: 400, isActive: true },
      { size: '10ml', price: 770, isActive: true },
      { size: '15ml', price: 1000, isActive: true },
      { size: '30ml', price: PRICE_30ML, isActive: true },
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

  const { signToken } = await import('../utils/jwt');
  adminToken = signToken({
    sub: String(admin._id),
    email: admin.email ?? undefined,
    role: 'admin',
  });
});

/* ==================================================================
 *  Helpers
 * ================================================================== */

async function makeMethod(name: string, extra: Record<string, unknown> = {}) {
  const method = await PaymentMethod.create({
    name,
    type: 'bkash',
    accountNumber: '01700000000',
    accountName: 'First Sniffer',
    instructions: ['Send to the personal number'],
    displayOrder: 0,
    isActive: true,
    ...extra,
  });
  return String(method._id);
}

/** Set the LEGACY store-wide advance rule. */
async function setLegacyAdvance(required: boolean, percent: number) {
  await updateSettings({
    advancePaymentRequired: required,
    advancePaymentPercent: percent,
  });
}

/** Create an advance option through the admin API and return its id. */
async function makeOption(
  body: Record<string, unknown>
): Promise<string> {
  const res = await request(app)
    .post('/api/advance-options')
    .set('Authorization', `Bearer ${adminToken}`)
    .send(body)
    .expect(201);
  return res.body?.data?.id as string;
}

/** Place a guest order, optionally choosing an advance option. */
async function placeOrder(
  paymentMethodId?: string,
  advanceOptionId?: string
) {
  const order = await createOrder(
    {
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '30ml', 1, ATOMIZER_ID)],
      shippingAddress: SHIPPING,
      ...(paymentMethodId ? { paymentMethod: paymentMethodId } : {}),
      ...(advanceOptionId ? { advanceOptionId } : {}),
    },
    ADMIN_ID
  );
  return order;
}

/* ==================================================================
 *  A — Admin CRUD
 * ================================================================== */

describe('Admin-managed advance options — CRUD', () => {
  it('creates an option and returns it to the admin', async () => {
    const res = await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: '30% Advance',
        percent: 30,
        description: 'Secure your order early — the rest on delivery.',
        displayOrder: 0,
        isActive: true,
      });

    expect(res.status).toBe(201);
    expect(res.body?.data?.name).toBe('30% Advance');
    expect(res.body?.data?.percent).toBe(30);
    expect(res.body?.data?.description).toBe(
      'Secure your order early — the rest on delivery.'
    );
    expect(res.body?.data?.isActive).toBe(true);
  });

  it('creates SEVERAL options — the list is unbounded', async () => {
    await makeOption({ name: '30% Advance', percent: 30 });
    await makeOption({ name: '50% Advance', percent: 50 });
    await makeOption({ name: 'Pay Full Amount', percent: 0 });

    const res = await request(app)
      .get('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(res.body?.data).toHaveLength(3);
  });

  it('accepts a 0% option — "pay the full amount" is a real option', async () => {
    const res = await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Pay Full Amount', percent: 0 })
      .expect(201);

    expect(res.body?.data?.percent).toBe(0);
    const stored = await AdvanceOption.findById(res.body?.data?.id).lean().exec();
    expect(stored?.percent).toBe(0);
  });

  it('edits an option', async () => {
    const id = await makeOption({ name: 'Standard Advance', percent: 30 });

    const res = await request(app)
      .put(`/api/advance-options/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ percent: 40, description: 'A little more up front.' })
      .expect(200);

    expect(res.body?.data?.percent).toBe(40);
    expect(res.body?.data?.description).toBe('A little more up front.');
  });

  it('deletes an option', async () => {
    const id = await makeOption({ name: 'Temporary', percent: 10 });

    await request(app)
      .delete(`/api/advance-options/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(await AdvanceOption.findById(id).lean().exec()).toBeNull();
  });

  it('validates the percentage', async () => {
    /* Negative. */
    await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Bad', percent: -1 })
      .expect(400);

    /* Above 100. */
    await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Bad', percent: 101 })
      .expect(400);

    /* A fraction — the admin's options are whole percentages. */
    await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Bad', percent: 33.5 })
      .expect(400);

    /* A name that is too short. */
    await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'x', percent: 30 })
      .expect(400);
  });

  it('refuses a duplicate name (case-insensitively)', async () => {
    await makeOption({ name: '30% Advance', percent: 30 });

    const res = await request(app)
      .post('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: '30% advance', percent: 30 })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/already exists/i);
  });

  it('is admin-only — a customer cannot manage the list', async () => {
    await request(app).get('/api/advance-options').expect(401);
    await request(app)
      .post('/api/advance-options')
      .send({ name: 'Sneaky', percent: 0 })
      .expect(401);
  });
});

/* ==================================================================
 *  B — The storefront sees the ACTIVE options only
 * ================================================================== */

describe('The storefront sees the ACTIVE options only', () => {
  it('lists the active options with their name, percent and description', async () => {
    await makeOption({
      name: '30% Advance',
      percent: 30,
      description: 'Pay 30% now, the rest on delivery.',
      displayOrder: 0,
    });

    const res = await request(app)
      .get('/api/public/advance-options')
      .expect(200);

    expect(res.body?.data).toHaveLength(1);
    expect(res.body?.data?.[0]).toMatchObject({
      name: '30% Advance',
      percent: 30,
      description: 'Pay 30% now, the rest on delivery.',
    });
  });

  it('never exposes an INACTIVE option', async () => {
    await makeOption({ name: 'Hidden', percent: 60, isActive: false });
    await makeOption({ name: 'Visible', percent: 30, isActive: true });

    const res = await request(app)
      .get('/api/public/advance-options')
      .expect(200);

    expect(res.body?.data).toHaveLength(1);
    expect(res.body?.data?.[0]?.name).toBe('Visible');
  });

  it('sorts by display order, then by name', async () => {
    await makeOption({ name: 'Zebra', percent: 10, displayOrder: 1 });
    await makeOption({ name: 'Alpha', percent: 20, displayOrder: 1 });
    await makeOption({ name: 'First', percent: 30, displayOrder: 0 });

    const res = await request(app)
      .get('/api/public/advance-options')
      .expect(200);

    expect(res.body?.data?.map((o: { name: string }) => o.name)).toEqual([
      'First',
      'Alpha',
      'Zebra',
    ]);
  });
});

/* ==================================================================
 *  C — The server reads the percentage
 * ================================================================== */

describe('The server reads the percentage — the client never sends one', () => {
  it('uses the CHOSEN option’s percentage', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '50% Advance', percent: 50 });

    const order = await placeOrder(methodId, optionId);

    expect(order.paymentSnapshot!.advancePercent).toBe(50);
    expect(order.paymentSnapshot!.advanceAmount).toBe(
      Math.round(order.total * 0.5)
    );
    expect(order.paymentSnapshot!.remainingOnDelivery).toBe(
      order.total - order.paymentSnapshot!.advanceAmount
    );
  });

  it('rejects a tampered advance percentage or amount', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });

    /* The create-order schema is `.strict()`, so a client-supplied
     * percentage/amount is rejected outright rather than ignored. */
    const res = await request(app)
      .post('/api/orders')
      .send({
        guestInfo: GUEST_INFO,
        items: [line(PRODUCT_ID, '30ml', 1, ATOMIZER_ID)],
        shippingAddress: SHIPPING,
        paymentMethod: methodId,
        advanceOptionId: optionId,
        advancePercent: 1,
        advanceAmount: 1,
        advanceOption: 'Sneaky',
      })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/validation failed/i);
  });

  it('rejects an UNKNOWN option id', async () => {
    const methodId = await makeMethod('bKash');

    await expect(
      placeOrder(methodId, String(new mongoose.Types.ObjectId()))
    ).rejects.toThrow();
  });

  it('rejects an INACTIVE option id', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({
      name: 'Retired',
      percent: 60,
      isActive: false,
    });

    await expect(placeOrder(methodId, optionId)).rejects.toThrow(
      /no longer available/i
    );
  });
});

/* ==================================================================
 *  D — The 0% option: "pay the full amount"
 * ================================================================== */

describe('The 0% option means PAY THE FULL AMOUNT', () => {
  it('charges the whole total up front and nothing on delivery', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({
      name: 'Pay Full Amount',
      percent: 0,
      description: 'Settle everything now.',
    });

    const order = await placeOrder(methodId, optionId);
    const snapshot = order.paymentSnapshot!;

    expect(snapshot.payFullAmount).toBe(true);
    expect(snapshot.advanceRequired).toBe(true);
    expect(snapshot.advancePercent).toBe(0);
    expect(snapshot.advanceAmount).toBe(order.total);
    expect(snapshot.remainingOnDelivery).toBe(0);
  });

  it('is DISTINGUISHABLE from "no advance at all"', async () => {
    const methodId = await makeMethod('bKash');

    /* No option at all, and the legacy rule off → no advance. */
    await setLegacyAdvance(false, 0);
    const noAdvance = await placeOrder(methodId);
    expect(noAdvance.paymentSnapshot!.payFullAmount).toBe(false);
    expect(noAdvance.paymentSnapshot!.advanceRequired).toBe(false);
    expect(noAdvance.paymentSnapshot!.advanceAmount).toBe(0);

    /* The 0% option → the whole amount up front. */
    const optionId = await makeOption({
      name: 'Pay Full Amount',
      percent: 0,
    });
    const full = await placeOrder(methodId, optionId);
    expect(full.paymentSnapshot!.payFullAmount).toBe(true);
    expect(full.paymentSnapshot!.advanceRequired).toBe(true);
    expect(full.paymentSnapshot!.advanceAmount).toBe(full.total);
  });

  it('reports the right payment terms', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: 'Pay Full Amount', percent: 0 });
    const order = await placeOrder(methodId, optionId);

    const terms = getPaymentTerms(order);
    expect(terms.advanceRequired).toBe(true);
    expect(terms.advanceAmount).toBe(order.total);
    expect(terms.remainingOnDelivery).toBe(0);
    expect(terms.settlementTarget).toBe(order.total);
  });
});

/* ==================================================================
 *  E — The snapshot freezes the option
 * ================================================================== */

describe('A placed order FREEZES the option it was priced on', () => {
  it('stores the option’s name and description on the order', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({
      name: '30% Advance',
      percent: 30,
      description: 'Pay 30% now, the rest on delivery.',
    });

    const order = await placeOrder(methodId, optionId);

    expect(order.paymentSnapshot!.advanceOptionId).toBe(optionId);
    expect(order.paymentSnapshot!.advanceOptionName).toBe('30% Advance');
    expect(order.paymentSnapshot!.advanceOptionDescription).toBe(
      'Pay 30% now, the rest on delivery.'
    );
  });

  it('a later RENAME does not rewrite the order', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    await request(app)
      .put(`/api/advance-options/${optionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Renamed Advance' })
      .expect(200);

    const stored = await Order.findById(order.id).lean().exec();
    expect(stored!.paymentSnapshot!.advanceOptionName).toBe('30% Advance');
  });

  it('a later RE-PERCENTAGE does not rewrite the order', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    await request(app)
      .put(`/api/advance-options/${optionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ percent: 80 })
      .expect(200);

    const stored = await Order.findById(order.id).lean().exec();
    expect(stored!.paymentSnapshot!.advancePercent).toBe(30);
    expect(stored!.paymentSnapshot!.advanceAmount).toBe(
      Math.round(stored!.total * 0.3)
    );
  });

  it('a later DELETE does not rewrite the order', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    await request(app)
      .delete(`/api/advance-options/${optionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const stored = await Order.findById(order.id).lean().exec();
    expect(stored!.paymentSnapshot!.advancePercent).toBe(30);
    expect(stored!.paymentSnapshot!.advanceAmount).toBe(
      Math.round(stored!.total * 0.3)
    );
  });
});

/* ==================================================================
 *  F — The per-order override still wins
 * ================================================================== */

describe('The per-order override still wins over the customer’s choice', () => {
  it('an override of 60 beats the customer’s 30%', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    const updated = await updateOrderDetails(order.id, {
      advancePaymentPercentOverride: 60,
    });

    expect(updated.advancePaymentPercentOverride).toBe(60);
    expect(updated.paymentSnapshot!.advancePercent).toBe(60);
    expect(updated.paymentSnapshot!.advanceAmount).toBe(
      Math.round(updated.total * 0.6)
    );
  });

  it('an override of 0 means "no advance for this order"', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    const updated = await updateOrderDetails(order.id, {
      advancePaymentPercentOverride: 0,
    });

    expect(updated.paymentSnapshot!.advanceRequired).toBe(false);
    expect(updated.paymentSnapshot!.advanceAmount).toBe(0);
    expect(updated.paymentSnapshot!.remainingOnDelivery).toBe(updated.total);
    /* An override is not the "pay in full" option. */
    expect(updated.paymentSnapshot!.payFullAmount).toBe(false);
  });

  it('clearing the override returns the order to the customer’s choice', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    await updateOrderDetails(order.id, { advancePaymentPercentOverride: 60 });
    const cleared = await updateOrderDetails(order.id, {
      advancePaymentPercentOverride: null,
    });

    expect(cleared.advancePaymentPercentOverride).toBeNull();
    expect(cleared.paymentSnapshot!.advancePercent).toBe(30);
  });

  it('rejects an override ABOVE 100', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    await expect(
      updateOrderDetails(order.id, { advancePaymentPercentOverride: 101 })
    ).rejects.toThrow();
  });

  /* ==================================================================
   *  THE REGRESSION
   *
   *  An override changes the PERCENTAGE for one order. It must NOT
   *  erase WHICH OPTION the customer chose.
   *
   *  The bug this pins: the override branch of the resolver returned
   *  `option: null`, so the rebuilt snapshot stored a null
   *  `advanceOptionId`. Clearing the override later then fell back to
   *  whatever option sorts first NOW — so a customer who chose "Pay
   *  Full Amount" was silently re-priced at 30% the moment an admin
   *  cleared a temporary override. The customer agreed to different
   *  terms and the order silently stopped honouring them.
   * ================================================================== */
  it('an override does NOT erase which option the customer chose', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({
      name: 'Pay Full Amount',
      percent: 0,
      description: 'Pay the whole order amount now.',
    });
    const order = await placeOrder(methodId, optionId);

    const overridden = await updateOrderDetails(order.id, {
      advancePaymentPercentOverride: 60,
    });

    /* The PERCENTAGE follows the override… */
    expect(overridden.paymentSnapshot!.advancePercent).toBe(60);
    expect(overridden.paymentSnapshot!.payFullAmount).toBe(false);
    /* …but the option's IDENTITY survives, so the order can be
     * restored to the customer's own choice later. */
    expect(overridden.paymentSnapshot!.advanceOptionId).toBe(optionId);
    expect(overridden.paymentSnapshot!.advanceOptionName).toBe(
      'Pay Full Amount'
    );
  });

  it('clearing the override restores the customer’s OWN option, not the first one', async () => {
    const methodId = await makeMethod('bKash');
    /* A SECOND option that sorts FIRST — the fallback would pick it. */
    await makeOption({ name: 'AAA First', percent: 30, displayOrder: 0 });
    const optionId = await makeOption({
      name: 'Pay Full Amount',
      percent: 0,
      displayOrder: 1,
    });
    const order = await placeOrder(methodId, optionId);

    await updateOrderDetails(order.id, { advancePaymentPercentOverride: 60 });
    const cleared = await updateOrderDetails(order.id, {
      advancePaymentPercentOverride: null,
    });

    expect(cleared.paymentSnapshot!.advancePercent).toBe(0);
    expect(cleared.paymentSnapshot!.payFullAmount).toBe(true);
    expect(cleared.paymentSnapshot!.advanceAmount).toBe(cleared.total);
    expect(cleared.paymentSnapshot!.remainingOnDelivery).toBe(0);
    expect(cleared.paymentSnapshot!.advanceOptionId).toBe(optionId);
    expect(cleared.paymentSnapshot!.advanceOptionName).toBe('Pay Full Amount');
  });
});

/* ==================================================================
 *  G — The rebuild uses the order's OWN option
 *
 *  THIS IS THE TRAP. Re-resolving from the collection would let an
 *  unrelated admin change rewrite what this customer owes: adding a new
 *  option at the top of the list and then editing the order's payment
 *  method would silently re-price the order.
 * ================================================================== */

describe('Rebuilding the snapshot uses the order’s OWN option', () => {
  it('changing the payment method keeps the customer’s 30%', async () => {
    const methodId = await makeMethod('bKash');
    const nagad = await makeMethod('Nagad', { type: 'nagad' });
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    const updated = await updateOrderDetails(order.id, {
      paymentMethod: nagad,
    });

    expect(updated.paymentSnapshot!.methodName).toBe('Nagad');
    expect(updated.paymentSnapshot!.advancePercent).toBe(30);
    expect(updated.paymentSnapshot!.advanceAmount).toBe(
      Math.round(updated.total * 0.3)
    );
  });

  it('THE TRAP: a new option that sorts FIRST does not change the order', async () => {
    const methodId = await makeMethod('bKash');
    const nagad = await makeMethod('Nagad', { type: 'nagad' });
    const optionId = await makeOption({
      name: '30% Advance',
      percent: 30,
      displayOrder: 5,
    });
    const order = await placeOrder(methodId, optionId);

    /* A NEW option that sorts FIRST (displayOrder 0). */
    await makeOption({
      name: '80% Advance',
      percent: 80,
      displayOrder: 0,
    });

    const updated = await updateOrderDetails(order.id, {
      paymentMethod: nagad,
    });

    /* The order keeps ITS OWN 30%, not the new 80% that is now first. */
    expect(updated.paymentSnapshot!.advancePercent).toBe(30);
    expect(updated.paymentSnapshot!.advanceAmount).toBe(
      Math.round(updated.total * 0.3)
    );
    expect(updated.paymentSnapshot!.advanceOptionName).toBe('30% Advance');
  });

  it('a DEACTIVATED option does not 400 the admin’s payment-method edit', async () => {
    const methodId = await makeMethod('bKash');
    const nagad = await makeMethod('Nagad', { type: 'nagad' });
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    await request(app)
      .put(`/api/advance-options/${optionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false })
      .expect(200);

    const updated = await updateOrderDetails(order.id, {
      paymentMethod: nagad,
    });

    expect(updated.paymentSnapshot!.advancePercent).toBe(30);
  });

  it('editing the NOTES does not rebuild the snapshot', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);
    const originalAmount = order.paymentSnapshot!.advanceAmount;

    await updateOrderDetails(order.id, { notes: 'Leave at the door' });

    const stored = await Order.findById(order.id).lean().exec();
    expect(stored!.paymentSnapshot!.advanceAmount).toBe(originalAmount);
    expect(stored!.notes).toBe('Leave at the door');
  });
});

/* ==================================================================
 *  H — The legacy fallback
 *
 *  The back-compatibility guarantee: a store charging 30% today must
 *  keep charging exactly 30% after the deploy, whether or not the admin
 *  has configured any option.
 * ================================================================== */

describe('The legacy Settings rule is the FALLBACK', () => {
  it('with NO options, the legacy rule still applies', async () => {
    await setLegacyAdvance(true, 30);
    const methodId = await makeMethod('bKash');

    const order = await placeOrder(methodId);

    expect(order.paymentSnapshot!.advancePercent).toBe(30);
    expect(order.paymentSnapshot!.advanceAmount).toBe(
      Math.round(order.total * 0.3)
    );
    expect(order.paymentSnapshot!.advanceOptionId).toBeNull();
  });

  it('with NO options and the legacy rule OFF, there is no advance', async () => {
    await setLegacyAdvance(false, 0);
    const methodId = await makeMethod('bKash');

    const order = await placeOrder(methodId);

    expect(order.paymentSnapshot!.advanceRequired).toBe(false);
    expect(order.paymentSnapshot!.advanceAmount).toBe(0);
    expect(order.paymentSnapshot!.remainingOnDelivery).toBe(order.total);
  });

  it('with options CONFIGURED, an order with no id uses the FIRST option', async () => {
    await setLegacyAdvance(true, 30);
    await makeOption({ name: '50% Advance', percent: 50, displayOrder: 0 });
    await makeOption({ name: '80% Advance', percent: 80, displayOrder: 1 });
    const methodId = await makeMethod('bKash');

    const order = await placeOrder(methodId);

    /* The FIRST ACTIVE OPTION wins — NOT the legacy 30%. */
    expect(order.paymentSnapshot!.advancePercent).toBe(50);
    expect(order.paymentSnapshot!.advanceAmount).toBe(
      Math.round(order.total * 0.5)
    );
    expect(order.paymentSnapshot!.advanceOptionName).toBe('50% Advance');
  });

  it('the RESOLVER never seeds — the legacy fallback stays reachable', async () => {
    await setLegacyAdvance(true, 30);
    const methodId = await makeMethod('bKash');

    /* Placing an order resolves the rule. If the resolver seeded, the
     * collection would now hold a seeded option and the legacy 30%
     * would be unreachable. */
    const order = await placeOrder(methodId);
    expect(order.paymentSnapshot!.advancePercent).toBe(30);

    /* Nothing was seeded by the order path. */
    expect(await AdvanceOption.countDocuments({})).toBe(0);
  });
});

/* ==================================================================
 *  I — The public settings payload is UNCHANGED
 *
 *  The back-compatibility pin. The storefront's settings call must keep
 *  exposing the legacy fields exactly as it did, so no other consumer
 *  of that payload breaks.
 * ================================================================== */

describe('The public settings payload is unchanged', () => {
  it('still exposes the legacy advance fields', async () => {
    await setLegacyAdvance(true, 30);

    const res = await request(app).get('/api/public/settings').expect(200);
    const data = res.body?.data ?? {};

    expect(data.orders?.advancePaymentRequired).toBe(true);
    expect(data.orders?.advancePaymentPercent).toBe(30);
    /* The flat aliases too. */
    expect(data.advancePaymentRequired).toBe(true);
    expect(data.advancePaymentPercent).toBe(30);
  });
});

/* ==================================================================
 *  J — The client mirror and the server formula agree
 *
 *  The checkout computes the advance client-side, because the order
 *  preview returns no advance info. A drift between the two would tell
 *  the customer to send the WRONG amount — and it would be invisible
 *  until a customer was mischarged.
 * ================================================================== */

describe('The client-side mirror matches the server formula', () => {
  /**
   * The client's `computeAdvance`, copied verbatim from
   * `frontend/src/features/checkout/components/checkout-form.tsx`.
   *
   * It is duplicated here on purpose: the point of the test is to pin
   * that the two expressions agree. If the client changes, this copy
   * must change with it — that is the alarm.
   */
  function clientComputeAdvance(
    total: number,
    rule: { required: boolean; percent: number; payFullAmount: boolean }
  ) {
    const advanceAmount = rule.payFullAmount
      ? total
      : rule.required
        ? Math.min(total, Math.round((total * rule.percent) / 100))
        : 0;
    const remainingOnDelivery = Math.max(0, total - advanceAmount);
    return {
      required: advanceAmount > 0,
      percent: rule.payFullAmount ? 0 : rule.percent,
      advanceAmount,
      remainingOnDelivery,
    };
  }

  /** The server's formula, as implemented in `buildPaymentSnapshot`. */
  function serverComputeAdvance(
    total: number,
    rule: { required: boolean; percent: number; payFullAmount: boolean }
  ) {
    const advanceAmount = rule.payFullAmount
      ? total
      : rule.required
        ? Math.min(total, Math.round((total * rule.percent) / 100))
        : 0;
    return {
      required: advanceAmount > 0,
      advanceAmount,
      remainingOnDelivery: Math.max(0, total - advanceAmount),
    };
  }

  it('agrees on a 30% option', () => {
    const total = 1667;
    const rule = { required: true, percent: 30, payFullAmount: false };

    const client = clientComputeAdvance(total, rule);
    const server = serverComputeAdvance(total, rule);

    expect(client.advanceAmount).toBe(server.advanceAmount);
    expect(client.remainingOnDelivery).toBe(server.remainingOnDelivery);
    expect(client.required).toBe(server.required);
    expect(client.advanceAmount).toBe(500);
  });

  it('agrees on a 0% "pay the full amount" option', () => {
    const total = 1667;
    const rule = { required: true, percent: 0, payFullAmount: true };

    const client = clientComputeAdvance(total, rule);
    const server = serverComputeAdvance(total, rule);

    expect(client.advanceAmount).toBe(server.advanceAmount);
    expect(client.remainingOnDelivery).toBe(server.remainingOnDelivery);
    expect(client.required).toBe(server.required);
    expect(client.advanceAmount).toBe(total);
    expect(client.remainingOnDelivery).toBe(0);
  });

  it('agrees on NO advance', () => {
    const total = 1667;
    const rule = { required: false, percent: 0, payFullAmount: false };

    const client = clientComputeAdvance(total, rule);
    const server = serverComputeAdvance(total, rule);

    expect(client.advanceAmount).toBe(server.advanceAmount);
    expect(client.advanceAmount).toBe(0);
    expect(client.remainingOnDelivery).toBe(total);
  });

  it('the SERVER agrees with the mirror on a real order', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({ name: '30% Advance', percent: 30 });
    const order = await placeOrder(methodId, optionId);

    const client = clientComputeAdvance(order.total, {
      required: true,
      percent: 30,
      payFullAmount: false,
    });

    expect(client.advanceAmount).toBe(order.paymentSnapshot!.advanceAmount);
    expect(client.remainingOnDelivery).toBe(
      order.paymentSnapshot!.remainingOnDelivery
    );
  });
});

/* ==================================================================
 *  K — The seed
 * ================================================================== */

describe('The default advance option is seeded exactly once', () => {
  it('seeds ONE option mirroring the legacy rule', async () => {
    await setLegacyAdvance(true, 30);

    await ensureDefaultAdvanceOptions();

    const options = await AdvanceOption.find({ isSeedMarker: { $ne: true } })
      .lean()
      .exec();
    expect(options).toHaveLength(1);
    expect(options[0]?.percent).toBe(30);
  });

  it('does NOT seed a "Pay Full Amount" option', async () => {
    await setLegacyAdvance(true, 30);

    await ensureDefaultAdvanceOptions();

    const options = await AdvanceOption.find({ isSeedMarker: { $ne: true } })
      .lean()
      .exec();
    /* Seeding it would offer customers a terms change on day one that
     * nobody authorised. The admin adds it deliberately. */
    expect(options.some((o) => o.percent === 0)).toBe(false);
  });

  it('seeds NOTHING when the legacy rule is OFF', async () => {
    await setLegacyAdvance(false, 0);

    await ensureDefaultAdvanceOptions();

    const options = await AdvanceOption.find({ isSeedMarker: { $ne: true } })
      .lean()
      .exec();
    expect(options).toHaveLength(0);
  });

  it('does not bring the defaults back after the admin deletes them', async () => {
    await setLegacyAdvance(true, 30);
    await ensureDefaultAdvanceOptions();

    const seeded = await AdvanceOption.find({ isSeedMarker: { $ne: true } })
      .lean()
      .exec();
    await AdvanceOption.deleteMany({ _id: { $in: seeded.map((o) => o._id) } });

    /* Seeding again must be a no-op — the marker survives. */
    await ensureDefaultAdvanceOptions();
    const after = await AdvanceOption.find({ isSeedMarker: { $ne: true } })
      .lean()
      .exec();
    expect(after).toHaveLength(0);
  });

  it('never exposes the marker to the storefront or the admin', async () => {
    await setLegacyAdvance(true, 30);
    await ensureDefaultAdvanceOptions();

    const publicRes = await request(app)
      .get('/api/public/advance-options')
      .expect(200);
    expect(
      publicRes.body?.data?.some((o: { name: string }) =>
        o.name.startsWith('__')
      )
    ).toBe(false);

    const adminRes = await request(app)
      .get('/api/advance-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(
      adminRes.body?.data?.some((o: { name: string }) => o.name.startsWith('__'))
    ).toBe(false);
  });

  it('the marker can never be resolved as an option by id', async () => {
    await setLegacyAdvance(true, 30);
    await ensureDefaultAdvanceOptions();

    const marker = await AdvanceOption.findOne({ isSeedMarker: true })
      .lean()
      .exec();
    expect(marker).toBeTruthy();

    const methodId = await makeMethod('bKash');
    /* The marker is not an advance option — selecting it must fail
     * rather than silently price the order at 0%. */
    await expect(placeOrder(methodId, String(marker!._id))).rejects.toThrow();
  });
});

/* ==================================================================
 *  L — The snapshot fields reach the API responses
 *
 *  TRAP 1: `toPublicOrder()` re-projects the snapshot field by field.
 *  A field that is stored but not projected is dropped from EVERY
 *  response — the order list, the order detail, and the track page.
 * ================================================================== */

describe('The snapshot fields reach the API responses', () => {
  it('the order detail carries the option name and description', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({
      name: 'Pay Full Amount',
      percent: 0,
      description: 'Settle everything now.',
    });
    const order = await placeOrder(methodId, optionId);

    const res = await request(app)
      .get(`/api/orders/${order.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(res.body?.data?.paymentSnapshot?.payFullAmount).toBe(true);
    expect(res.body?.data?.paymentSnapshot?.advanceOptionId).toBe(optionId);
    expect(res.body?.data?.paymentSnapshot?.advanceOptionName).toBe(
      'Pay Full Amount'
    );
    expect(res.body?.data?.paymentSnapshot?.advanceOptionDescription).toBe(
      'Settle everything now.'
    );
  });

  it('the ORDER LIST carries them too', async () => {
    const methodId = await makeMethod('bKash');
    const optionId = await makeOption({
      name: '30% Advance',
      percent: 30,
      description: 'Pay 30% now.',
    });
    await placeOrder(methodId, optionId);

    const res = await request(app)
      .get('/api/orders')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const first = res.body?.data?.results?.[0];
    expect(first?.paymentSnapshot?.advanceOptionName).toBe('30% Advance');
    expect(first?.paymentSnapshot?.advanceOptionDescription).toBe(
      'Pay 30% now.'
    );
  });
});

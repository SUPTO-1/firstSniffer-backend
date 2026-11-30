import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { Product } from '../modules/product/product.model';
import { Combo } from '../modules/combo/combo.model';
import { Order } from '../modules/order/order.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import '../modules/paymentMethod/paymentMethod.model';
import '../modules/coupon/coupon.model';
import '../modules/settings/settings.model';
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
 * Regression tests for an order that contains ONLY combo bundles.
 *
 * THE BUG
 * -------
 * The storefront lets a customer put a bundle in their bag on its own —
 * that is the whole point of a bundle: it is bought INSTEAD of the
 * individual bottles. But the order schema said `items.min(1)`, so:
 *
 *   - the order PREVIEW (`POST /api/public/order/calculate`) answered
 *     422, and the storefront swallowed that failure and fell back to a
 *     client-side estimate — so the customer was shown a delivery
 *     charge and total the server had never agreed to;
 *
 *   - the order itself (`POST /api/orders`) answered 422 as well, and
 *     the customer got a toast instead of a bundle.
 *
 * The order SERVICE was always capable of it — `calculateOrder` handles
 * an empty `items` array and prices the bundles on their own. Only the
 * validation was wrong.
 *
 * THE FIX
 * -------
 * The "at least one line" rule now applies to the COMBINED list: an
 * order must carry at least one product line OR at least one bundle.
 * These tests lock that in, and also lock in that an order with NEITHER
 * is still rejected — the fix must not have turned a genuine
 * empty-order mistake into a silent success.
 */

let app: ReturnType<typeof createApp>;
let tax: TaxonomyFixture;

let PRODUCT_ID: string;
let COMBO_ID: string;

const GUEST_INFO = {
  name: 'Bundle Buyer',
  phone: '01788888888',
  email: 'bundle@example.com',
  label: 'Home',
  district: 'Chattogram',
  area: 'Gulshan',
  address: 'House 4, Road 4, Block D',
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
  // A bottle for every selling size — order lines must name one. The id
  // itself is not needed here: the harness's `line()` helper reads it.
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
    variants: [{ size: '10ml', price: 770, isActive: true }],
    safetyBufferMl: 0,
    lowStockThresholdMl: 30,
  });
  PRODUCT_ID = String(product._id);

  await InventoryBatch.create({
    product: product._id,
    productName: 'Dior Sauvage',
    sourceBottleSizeMl: 100,
    quantity: 1,
    totalMl: 100,
    remainingMl: 100,
    purchaseCost: 15000,
    purchaseDate: new Date(),
    supplier: 'Test',
    notes: '',
    isActive: true,
  });

  const combo = await Combo.create({
    name: 'Sauvage Duo',
    slug: 'sauvage-duo',
    products: [{ product: product._id, size: '10ml', millilitres: 10 }],
    comboPrice: 1400,
    image: { url: 'https://img.test/duo.png', fileId: 'file_duo' },
    isActive: true,
  });
  COMBO_ID = String(combo._id);
});

describe('An order made of bundles only', () => {
  it('is ACCEPTED by the order-preview endpoint', async () => {
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [],
        combos: [{ combo: COMBO_ID, quantity: 1 }],
        shippingZone: 'inside-ctg',
      });

    expect(res.status).toBe(200);
    /* The preview must price the bundle — not fall back to nothing. */
    expect(res.body?.data?.subtotal).toBe(1400);
    expect(res.body?.data?.combos?.length).toBe(1);
  });

  it('is ACCEPTED by the order endpoint and creates the order', async () => {
    const res = await request(app).post('/api/orders').send({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [],
      combos: [{ combo: COMBO_ID, quantity: 1 }],
      shippingAddress: SHIPPING,
    });

    expect(res.status).toBe(201);
    expect(res.body?.data?.orderNumber).toBeTruthy();

    const saved = await Order.findOne({ orderNumber: res.body?.data?.orderNumber });
    expect(saved).toBeTruthy();
    expect(saved?.items?.length ?? 0).toBe(0);
    expect(saved?.combos?.length).toBe(1);
  });

  it('still REJECTS an order with neither products nor bundles', async () => {
    const res = await request(app).post('/api/orders').send({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [],
      shippingAddress: SHIPPING,
    });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/at least one line/i);
  });

  it('still REJECTS an empty preview', async () => {
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({ items: [], shippingZone: 'inside-ctg' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/at least one line/i);
  });

  it('accepts a MIXED order — products and bundles together', async () => {
    const res = await request(app).post('/api/orders').send({
      guestInfo: GUEST_INFO,
      orderSource: 'online',
      items: [line(PRODUCT_ID, '10ml', 1)],
      combos: [{ combo: COMBO_ID, quantity: 1 }],
      shippingAddress: SHIPPING,
    });

    expect(res.status).toBe(201);
    const saved = await Order.findOne({ orderNumber: res.body?.data?.orderNumber });
    expect(saved?.items?.length).toBe(1);
    expect(saved?.combos?.length).toBe(1);
  });
});

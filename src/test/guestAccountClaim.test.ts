import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { Product } from '../modules/product/product.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import { Order } from '../modules/order/order.model';
import { User } from '../modules/user/user.model';
import { setEmailTransportOverride } from '../modules/email/email.service';
import { issueInitialOtp } from '../modules/auth/otpChallenge.service';
import { register, verifyOtpAndActivate } from '../modules/auth/auth.service';
import { findOrCreateGuestUser } from '../modules/order/guest.service';
import { verifyPassword } from '../utils/bcrypt';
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
 * THE GUEST ACCOUNT CLAIM.
 *
 * A guest checks out with an email. Later they register with that same
 * email. Before this feature they were told "An account with this email
 * already exists" and had no way forward — the guest row created at
 * checkout defaulted to `emailVerified: true`, so it was
 * indistinguishable from a real account.
 *
 * Now the guest row is PROMOTED rather than rejected, and the guest
 * orders are transferred onto the new account — but only after the
 * customer has PROVED they own the mailbox by completing the email OTP.
 *
 * THE SECURITY INVARIANT
 * ----------------------
 * `guest.service.ts` refuses to merge guest orders on a PHONE match,
 * because Bangladeshi phone numbers are transferable and typo-prone and
 * a wrong match leaks one customer's order history (and address) to
 * another. That rule is untouched. What makes the claim safe is that it
 * is gated on an OTP sent to the exact address — a strictly stronger
 * proof than a phone number.
 *
 * These tests run against a real mongod: the behaviour under test is
 * mostly about Mongo semantics (the unique-sparse index on `email`, and
 * whether an order's `customer` ref survives an update).
 */

let app: ReturnType<typeof createApp>;
let tax: TaxonomyFixture;

let PRODUCT_ID: string;
/** A bottle that comes in every size — the compatible default. */
let ATOMIZER_ID: string;

const GUEST_EMAIL = 'guest.shopper@example.com';
const GUEST_PHONE = '01799999999';
const PASSWORD = 'Str0ng@Pass';

const GUEST_INFO = {
  name: 'Guest Shopper',
  phone: GUEST_PHONE,
  email: GUEST_EMAIL,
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

/**
 * Place a guest order.
 *
 * The order is created through the real service so the guest User row,
 * the `guestInfo` snapshot and the `publicToken` are all produced the
 * way production produces them.
 */
async function placeGuestOrder(
  overrides: Partial<typeof GUEST_INFO> = {},
  size: '3ml' | '5ml' | '10ml' | '15ml' | '30ml' = '30ml'
): Promise<string> {
  const { createOrder } = await import('../modules/order/order.service');
  const guestInfo = { ...GUEST_INFO, ...overrides };

  const order = await createOrder(
    {
      guestInfo,
      orderSource: 'online',
      items: [line(PRODUCT_ID, size, 1, ATOMIZER_ID)],
      shippingAddress: SHIPPING,
    },
    '' // no authenticated actor
  );

  return order.orderNumber;
}

/** The order number of the most recent guest order. */
async function latestOrder(): Promise<{
  _id: unknown;
  customer: unknown;
  guestInfo: { email?: string | null } | undefined;
  publicToken?: string | null;
}> {
  const doc = await Order.findOne({ 'guestInfo.email': GUEST_EMAIL })
    .sort({ createdAt: -1 })
    .lean()
    .exec();
  expect(doc).not.toBeNull();
  return doc as never;
}

/**
 * Issue an OTP and return the plaintext code.
 *
 * The stored value is a bcrypt hash, so the code cannot be read back
 * from the challenge document. `issueInitialOtp` returns the plaintext
 * code it just generated, which is what the test needs.
 */
async function issueOtp(email = GUEST_EMAIL): Promise<string> {
  const { otp } = await issueInitialOtp(email);
  return otp;
}

/** Read a user back WITH its password hash. */
function userByEmail(email: string) {
  return User.findOne({ email }).select('+password');
}

/**
 * Insert a DUPLICATE guest row with the same email.
 *
 * The users collection has a `unique + sparse` index on `email`, which
 * is exactly what stops the application from reaching this state — the
 * guest lookup now matches on email as well as phone, so a second guest
 * with the same email reuses the first row.
 *
 * The index is therefore dropped for the duration of the insert. It is
 * NOT rebuilt here: while the duplicate exists the unique index cannot
 * be rebuilt (that is the whole point of it), and `clearTestDb` empties
 * the collection between tests, so the index is restored by the next
 * test's schema sync.
 */
async function insertDuplicateGuestRow(email: string): Promise<unknown> {
  const collection = User.collection;
  await collection.dropIndex('email_1').catch(() => undefined);

  const result = await collection.insertOne({
    name: 'Older Guest',
    email,
    password: null,
    role: 'customer',
    isGuest: true,
    isActive: true,
    addresses: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  return result.insertedId;
}

beforeAll(async () => {
  await connectTestDb();
  app = createApp();
});

afterAll(async () => {
  setEmailTransportOverride(null);
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  resetRateLimitBuckets();
  setEmailTransportOverride({ sent: true, id: 'test-message-id' });

  /**
   * Restore the unique-sparse index on `email`.
   *
   * A test that simulates a duplicate guest row has to drop it (that is
   * the only way to reach that state), and the collection is empty now,
   * so the index can be rebuilt cleanly. Doing it here means every test
   * starts from the same schema the application uses.
   */
  await User.collection.createIndex(
    { email: 1 },
    { unique: true, sparse: true, name: 'email_1' }
  );

  tax = await seedTaxonomy();
  // A bottle for every selling size — order lines must name one.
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
    quantity: 1,
    totalMl: 100,
    remainingMl: 100,
    purchaseCost: 15000,
    purchaseDate: new Date(),
    supplier: 'Test',
    notes: '',
    isActive: true,
  });
});

/* ==================================================================
 *  The HTTP contract
 * ================================================================== */

describe('The HTTP endpoints tell the storefront what happened', () => {
  it('register returns claimedOrders instead of a conflict', async () => {
    await placeGuestOrder();

    const res = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Guest Shopper',
        email: GUEST_EMAIL,
        password: PASSWORD,
        phone: GUEST_PHONE,
      });

    // THE BUG: this used to be 409 "An account with this email already
    // exists".
    expect(res.status).toBe(201);
    expect(res.body?.data?.verificationRequired).toBe(true);
    expect(res.body?.data?.claimedOrders).toBe(1);
  });

  it('verify-otp returns the number of orders that were claimed', async () => {
    await placeGuestOrder();

    await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Guest Shopper',
        email: GUEST_EMAIL,
        password: PASSWORD,
      });

    const otp = await issueOtp();
    const res = await request(app)
      .post('/api/auth/verify-otp')
      .send({ email: GUEST_EMAIL, otp });

    expect(res.status).toBe(200);
    expect(res.body?.data?.claimedOrders).toBe(1);
    expect(res.body?.data?.id).toBeTruthy();
  });
});

/* ==================================================================
 *  The starting position
 * ================================================================== */

describe('A guest checkout creates a guest row, not an account', () => {
  it('creates an isGuest row with no password', async () => {
    await placeGuestOrder();

    const guest = await userByEmail(GUEST_EMAIL);
    expect(guest).not.toBeNull();
    expect(guest?.isGuest).toBe(true);
    expect(guest?.password ?? null).toBeNull();
  });

  it('leaves the order pointing at the guest row, with a snapshot and a token', async () => {
    await placeGuestOrder();
    const order = await latestOrder();

    expect(order.customer).toBeTruthy();
    expect(order.guestInfo?.email).toBe(GUEST_EMAIL);
    expect(order.publicToken).toBeTruthy();
  });
});

/* ==================================================================
 *  Registering with the guest email
 * ================================================================== */

describe('Registering with an email that belongs to a guest', () => {
  it('does NOT return "an account with this email already exists"', async () => {
    await placeGuestOrder();

    const result = await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
      phone: GUEST_PHONE,
    });

    // THE BUG: this used to throw ApiError.conflict.
    expect(result.verificationRequired).toBe(true);
    expect(result.email).toBe(GUEST_EMAIL);
  });

  it('promotes the guest row instead of creating a second one', async () => {
    await placeGuestOrder();
    const before = await userByEmail(GUEST_EMAIL);

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
      phone: GUEST_PHONE,
    });

    const users = await User.find({ email: GUEST_EMAIL }).lean();
    expect(users).toHaveLength(1);
    expect(String(users[0]._id)).toBe(String(before?._id));
    expect(users[0].isGuest).toBe(false);
  });

  it('leaves the account LOCKED until the code is verified', async () => {
    await placeGuestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
      phone: GUEST_PHONE,
    });

    const doc = await userByEmail(GUEST_EMAIL);
    expect(doc?.isActive).toBe(false);
    expect(doc?.emailVerified).toBe(false);
  });

  it('stores the password HASHED, never in plaintext', async () => {
    await placeGuestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
      phone: GUEST_PHONE,
    });

    const doc = await userByEmail(GUEST_EMAIL);
    expect(doc?.password).toBeTruthy();
    expect(doc?.password).not.toBe(PASSWORD);
    expect(await verifyPassword(PASSWORD, doc?.password ?? '')).toBe(true);
  });

  it('keeps the guest row own name, phone and delivery address', async () => {
    await placeGuestOrder();

    await register({
      name: 'A Different Name',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });

    const doc = await userByEmail(GUEST_EMAIL);
    expect(doc?.name).toBe(GUEST_INFO.name);
    expect(doc?.phone).toBe(GUEST_PHONE);
    expect(doc?.addresses?.length).toBeGreaterThan(0);
  });

  it('reports how many guest orders are waiting for the address', async () => {
    await placeGuestOrder();
    await placeGuestOrder({ phone: '01799999998' }, '5ml');

    const result = await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });

    expect(result.claimedOrders).toBe(2);
  });
});

/* ==================================================================
 *  The transfer happens only after the code is verified
 * ================================================================== */

describe('The order moves only after the email is verified', () => {
  it('does NOT move the order at register time', async () => {
    await placeGuestOrder();
    const before = await latestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });

    const after = await latestOrder();
    expect(String(after.customer)).toBe(String(before.customer));
  });

  it('moves the order onto the account when the code is verified', async () => {
    await placeGuestOrder();
    const before = await latestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });

    const otp = await issueOtp();
    const result = await verifyOtpAndActivate(GUEST_EMAIL, otp);

    expect(result.claimedOrders).toBe(1);

    const after = await latestOrder();
    expect(String(after.customer)).toBe(String(before.customer));
    // ...and that customer is now the promoted account.
    const doc = await userByEmail(GUEST_EMAIL);
    expect(String(after.customer)).toBe(String(doc?._id));
  });

  it('unlocks the account on verification', async () => {
    await placeGuestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });

    const otp = await issueOtp();
    await verifyOtpAndActivate(GUEST_EMAIL, otp);

    const doc = await userByEmail(GUEST_EMAIL);
    expect(doc?.isGuest).toBe(false);
    expect(doc?.isActive).toBe(true);
    expect(doc?.emailVerified).toBe(true);
  });

  it('leaves the guest snapshot and the tracking token UNTOUCHED', async () => {
    await placeGuestOrder();
    const before = await latestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    await verifyOtpAndActivate(GUEST_EMAIL, otp);

    const after = await latestOrder();
    // The snapshot is the authoritative record for the order emails —
    // clearing it would break the confirmation email.
    expect(after.guestInfo?.email).toBe(GUEST_EMAIL);
    expect(after.publicToken).toBe(before.publicToken);
  });

  it('lets the customer log in with the password they registered', async () => {
    await placeGuestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    await verifyOtpAndActivate(GUEST_EMAIL, otp);

    const doc = await userByEmail(GUEST_EMAIL);
    expect(await verifyPassword(PASSWORD, doc?.password ?? '')).toBe(true);
  });

  it('is idempotent — verifying twice does not duplicate or lose the order', async () => {
    await placeGuestOrder();

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });

    const otp = await issueOtp();
    const first = await verifyOtpAndActivate(GUEST_EMAIL, otp);
    expect(first.claimedOrders).toBe(1);

    /**
     * A second verification of the same address.
     *
     * The count is "orders carrying this email", which is a STABLE
     * number — it is what the account owns, not a tally of what this
     * particular request moved. So it is 1 again, and the order is
     * still attached to the same account. What matters is that nothing
     * is duplicated and nothing is lost.
     */
    const otp2 = await issueOtp();
    const second = await verifyOtpAndActivate(GUEST_EMAIL, otp2);
    expect(second.claimedOrders).toBe(1);

    const orders = await Order.find({ 'guestInfo.email': GUEST_EMAIL }).lean();
    expect(orders).toHaveLength(1);

    const account = await userByEmail(GUEST_EMAIL);
    expect(String(orders[0].customer)).toBe(String(account?._id));
  });
});

/* ==================================================================
 *  Only the RIGHT orders move
 * ================================================================== */

describe('Only orders that really belong to the address are moved', () => {
  it('does not move a guest order that has no email', async () => {
    // A guest who gave no email — there is no link to the account.
    await placeGuestOrder({ email: undefined as unknown as string });

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    const result = await verifyOtpAndActivate(GUEST_EMAIL, otp);

    expect(result.claimedOrders).toBe(0);
  });

  it('does not move a guest order made with a DIFFERENT email', async () => {
    await placeGuestOrder({ email: 'someone.else@example.com' });

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    const result = await verifyOtpAndActivate(GUEST_EMAIL, otp);

    expect(result.claimedOrders).toBe(0);

    // The other person's order still points at its own guest row.
    const other = await Order.findOne({
      'guestInfo.email': 'someone.else@example.com',
    })
      .lean()
      .exec();
    expect(other).not.toBeNull();
    const otherOwner = await User.findById(other!.customer as unknown as string).lean();
    expect(otherOwner?.isGuest).toBe(true);
  });
});

/* ==================================================================
 *  Existing accounts are NOT affected
 * ================================================================== */

describe('Existing registered accounts are unaffected', () => {
  it('still refuses to register an already-verified account', async () => {
    await User.create({
      name: 'Real Customer',
      email: 'real.customer@example.com',
      password: await hashFor(PASSWORD),
      role: 'customer',
      isGuest: false,
      isActive: true,
      emailVerified: true,
      addresses: [],
    });

    await expect(
      register({
        name: 'Real Customer',
        email: 'real.customer@example.com',
        password: 'Different@123',
      })
    ).rejects.toThrow(/already exists/i);
  });

  it('still reuses a PENDING account rather than failing', async () => {
    await User.create({
      name: 'Pending Customer',
      email: 'pending.customer@example.com',
      password: await hashFor(PASSWORD),
      role: 'customer',
      isGuest: false,
      isActive: false,
      emailVerified: false,
      addresses: [],
    });

    const result = await register({
      name: 'Pending Customer',
      email: 'pending.customer@example.com',
      password: PASSWORD,
    });

    expect(result.verificationRequired).toBe(true);
    expect(result.claimedOrders).toBe(0);
  });

  it('reports no claim for an ordinary new registration', async () => {
    const result = await register({
      name: 'Brand New',
      email: 'brand.new@example.com',
      password: PASSWORD,
    });

    expect(result.verificationRequired).toBe(true);
    expect(result.claimedOrders).toBe(0);
  });
});

/* ==================================================================
 *  Duplicate guest rows
 * ================================================================== */

describe('Duplicate guest rows sharing an email', () => {
  it('moves ALL of their orders and deactivates the extra rows', async () => {
    await placeGuestOrder();

    /**
     * A second guest row with the same email, holding a second order.
     *
     * The transfer has to find orders by EMAIL rather than by
     * `customer`, because this order belongs to the other guest row.
     */
    const extraId = await insertDuplicateGuestRow(GUEST_EMAIL);

    const firstOrder = await latestOrder();
    await Order.collection.insertOne({
      orderNumber: 'FS-TEST-DUPLICATE',
      customer: extraId,
      guestInfo: { ...GUEST_INFO },
      orderSource: 'online',
      items: [],
      combos: [],
      subtotal: 1250,
      discount: 0,
      shippingCharge: 60,
      shippingZone: 'inside-ctg',
      total: 1310,
      paidAmount: 0,
      paymentStatus: 'unpaid',
      orderStatus: 'pending',
      shippingAddress: SHIPPING,
      publicToken: 'f'.repeat(32),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    const result = await verifyOtpAndActivate(GUEST_EMAIL, otp);

    expect(result.claimedOrders).toBe(2);

    // The promoted account owns every order carrying this email.
    const account = await userByEmail(GUEST_EMAIL);
    const orders = await Order.find({ 'guestInfo.email': GUEST_EMAIL }).lean();
    expect(orders).toHaveLength(2);
    for (const o of orders) {
      expect(String(o.customer)).toBe(String(account?._id));
    }

    // And the extra row was deactivated, not deleted.
    const stillThere = await User.findById(extraId).lean();
    expect(stillThere).not.toBeNull();
    expect(stillThere?.isActive).toBe(false);

    // The first order is still the one from the guest checkout.
    expect(firstOrder.customer).toBeTruthy();
  });

  it('DEACTIVATES the duplicate rows instead of deleting them', async () => {
    await placeGuestOrder();

    /**
     * A second guest row with the same email, made to simulate the state
     * that older data (or a race) can still be in.
     */
    const extraId = await insertDuplicateGuestRow(GUEST_EMAIL);

    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    await verifyOtpAndActivate(GUEST_EMAIL, otp);

    const stillThere = await User.findById(extraId).lean();
    expect(stillThere).not.toBeNull();
    expect(stillThere?.isActive).toBe(false);
  });
});

/* ==================================================================
 *  The guest checkout crash
 * ================================================================== */

describe('Guest checkout no longer crashes on a duplicate email', () => {
  it('reuses the row when a REGISTERED account already holds the email', async () => {
    // The customer registered first...
    await register({
      name: 'Guest Shopper',
      email: GUEST_EMAIL,
      password: PASSWORD,
    });
    const otp = await issueOtp();
    await verifyOtpAndActivate(GUEST_EMAIL, otp);

    // ...and now checks out as a guest with the same email. This used
    // to throw E11000 on the unique index, surfacing as a bare 409.
    const ref = await findOrCreateGuestUser(GUEST_INFO);
    expect(ref.isGuest).toBe(false);

    const account = await userByEmail(GUEST_EMAIL);
    expect(String(ref.id)).toBe(String(account?._id));
  });

  it('reuses the GUEST row when a guest checks out twice with the same email', async () => {
    const first = await findOrCreateGuestUser(GUEST_INFO);
    const second = await findOrCreateGuestUser({
      ...GUEST_INFO,
      phone: '01799999998',
    });

    expect(second.id).toBe(first.id);
  });
});

/* ==================================================================
 *  Helper
 * ================================================================== */

/** Hash a password for a fixture user. */
async function hashFor(plain: string): Promise<string> {
  const { hashPassword } = await import('../utils/bcrypt');
  return hashPassword(plain);
}

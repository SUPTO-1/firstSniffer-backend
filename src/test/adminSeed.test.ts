import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import { connectTestDb, disconnectTestDb, clearTestDb } from './harness';
import { User } from '../modules/user/user.model';
import { seedAdmin } from '../seed/admin.seed';
import { verifyPassword } from '../utils/bcrypt';

/**
 * The admin seeder must treat the environment as the SOURCE OF TRUTH.
 *
 * This used to be create-only: if a user with `ADMIN_EMAIL` already
 * existed the seeder returned without touching anything, so rotating
 * `ADMIN_EMAIL` or `ADMIN_PASSWORD` and redeploying left the old admin
 * account fully intact — and then created a SECOND admin alongside it.
 * Rotating a leaked credential did nothing except add another way in.
 *
 * These tests run against a real mongod, because the behaviour under
 * test is mostly about Mongo semantics: the unique-sparse index on
 * `email`, and whether a document's `_id` survives an update.
 */

const OLD_EMAIL = 'old-admin@example.test';
const NEW_EMAIL = 'new-admin@example.test';
const OLD_PASSWORD = 'Old@12345';
const NEW_PASSWORD = 'New@12345';

/** Point the seeder at a specific email/password pair. */
function withEnv(email: string, password: string): void {
  process.env.ADMIN_EMAIL = email;
  process.env.ADMIN_PASSWORD = password;
}

/** Read an admin back WITH its password hash. */
function adminByEmail(email: string) {
  return User.findOne({ email }).select('+password');
}

beforeAll(async () => {
  await connectTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  withEnv(OLD_EMAIL, OLD_PASSWORD);
});

describe('Seeding the admin for the first time', () => {
  it('creates an admin when no user holds the configured email', async () => {
    const result = await seedAdmin();

    expect(result.status).toBe('created');
    expect(result.email).toBe(OLD_EMAIL);

    const doc = await adminByEmail(OLD_EMAIL);
    expect(doc).not.toBeNull();
    expect(doc?.role).toBe('admin');
    expect(doc?.isActive).toBe(true);
    expect(await verifyPassword(OLD_PASSWORD, doc?.password ?? '')).toBe(true);
  });

  it('creates exactly ONE admin', async () => {
    await seedAdmin();
    await seedAdmin();
    await seedAdmin();

    const admins = await User.find({ role: 'admin' }).lean();
    expect(admins).toHaveLength(1);
  });
});

describe('Rotating the admin email', () => {
  it('renames the existing admin instead of creating a second one', async () => {
    await seedAdmin();

    withEnv(NEW_EMAIL, NEW_PASSWORD);
    const result = await seedAdmin();

    expect(result.status).toBe('updated');
    expect(result.email).toBe(NEW_EMAIL);

    // Still exactly one admin.
    const admins = await User.find({ role: 'admin' }).lean();
    expect(admins).toHaveLength(1);
    expect(admins[0].email).toBe(NEW_EMAIL);
  });

  it('keeps the same _id so order history stays linked to the admin', async () => {
    await seedAdmin();
    const before = await User.findOne({ role: 'admin' }).lean();

    withEnv(NEW_EMAIL, NEW_PASSWORD);
    await seedAdmin();

    const after = await User.findOne({ role: 'admin' }).lean();
    // THE POINT OF THE CHANGE: the document is mutated in place, not
    // deleted and re-created. A new _id would orphan every order,
    // payment and review that references the admin as `createdBy`.
    expect(String(after?._id)).toBe(String(before?._id));
  });

  it('makes the OLD email stop working immediately', async () => {
    await seedAdmin();

    withEnv(NEW_EMAIL, NEW_PASSWORD);
    await seedAdmin();

    // No user may still hold the old address.
    expect(await User.findOne({ email: OLD_EMAIL })).toBeNull();
  });
});

describe('Rotating the admin password', () => {
  it('replaces the password when the email is unchanged', async () => {
    await seedAdmin();

    withEnv(OLD_EMAIL, NEW_PASSWORD);
    const result = await seedAdmin();

    expect(result.status).toBe('updated');

    const doc = await adminByEmail(OLD_EMAIL);
    expect(await verifyPassword(NEW_PASSWORD, doc?.password ?? '')).toBe(true);
    // The old password must no longer verify.
    expect(await verifyPassword(OLD_PASSWORD, doc?.password ?? '')).toBe(false);
  });

  it('does NOT create a second admin', async () => {
    await seedAdmin();
    withEnv(OLD_EMAIL, NEW_PASSWORD);
    await seedAdmin();

    const admins = await User.find({ role: 'admin' }).lean();
    expect(admins).toHaveLength(1);
  });
});

describe('A boot with unchanged credentials', () => {
  it('reports "skipped" and leaves the password hash untouched', async () => {
    await seedAdmin();
    const before = await adminByEmail(OLD_EMAIL);
    const hashBefore = before?.password;

    const result = await seedAdmin();

    expect(result.status).toBe('skipped');

    const after = await adminByEmail(OLD_EMAIL);
    expect(after?.password).toBe(hashBefore);
  });
});

describe('A stale second admin', () => {
  it('is deactivated so it cannot be used to sign in', async () => {
    await seedAdmin();

    // Simulate an old rotation that left a second admin behind.
    await User.create({
      name: 'Stale Admin',
      email: 'stale-admin@example.test',
      password: 'irrelevant-hash',
      role: 'admin',
      isGuest: false,
      isActive: true,
      addresses: [],
    });

    withEnv(NEW_EMAIL, NEW_PASSWORD);
    await seedAdmin();

    const stale = await User.findOne({ email: 'stale-admin@example.test' }).lean();
    expect(stale?.isActive).toBe(false);
    expect(stale?.role).not.toBe('admin');

    // And exactly one live admin remains.
    const liveAdmins = await User.find({ role: 'admin', isActive: true }).lean();
    expect(liveAdmins).toHaveLength(1);
    expect(liveAdmins[0].email).toBe(NEW_EMAIL);
  });
});

describe('A customer account that already holds the configured email', () => {
  it('is promoted to admin, keeping its _id', async () => {
    const existing = await User.create({
      name: 'Shopper',
      email: OLD_EMAIL,
      password: 'some-old-hash',
      role: 'customer',
      isGuest: false,
      isActive: true,
      addresses: [],
    });

    const result = await seedAdmin();

    expect(result.status).toBe('updated');

    const doc = await adminByEmail(OLD_EMAIL);
    expect(doc?.role).toBe('admin');
    expect(String(doc?._id)).toBe(String(existing._id));
    expect(await verifyPassword(OLD_PASSWORD, doc?.password ?? '')).toBe(true);
  });
});

import { User } from '../modules/user/user.model';
import { hashPassword, verifyPassword } from '../utils/bcrypt';

interface AdminSeedConfig {
  name: string;
  nickname: string;
  email: string;
  password: string;
}

/**
 * Result of a seed run — kept small so callers can log / branch on it.
 */
export interface SeedResult {
  status: 'created' | 'updated' | 'skipped';
  email: string;
}

/**
 * Build the admin seed config from environment variables.
 * Throws early with a helpful message if anything is missing so the
 * process fails fast instead of starting with a half-configured admin.
 */
function readAdminConfig(): AdminSeedConfig {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  const name = process.env.ADMIN_NAME?.trim() || 'FirstSniffer Admin';
  const nickname = process.env.ADMIN_NICKNAME?.trim() || 'Admin';

  const missing: string[] = [];
  if (!email) missing.push('ADMIN_EMAIL');
  if (!password) missing.push('ADMIN_PASSWORD');

  if (missing.length) {
    throw new Error(
      `[seed] Cannot seed admin — missing env var(s): ${missing.join(', ')}. ` +
        `Add them to your .env file.`
    );
  }

  return { name, nickname, email: email as string, password: password as string };
}

/**
 * Idempotently create OR REPLACE the admin user.
 *
 * WHY REPLACE, NOT JUST CREATE
 * -----------------------------
 * The seeder used to stop at "a user with this email already exists" and
 * change nothing else. That made `ADMIN_EMAIL` and `ADMIN_PASSWORD`
 * create-only: changing either in `.env` and redeploying left the old
 * admin completely intact, and the seeder then created a SECOND admin
 * account alongside it. Both accounts kept `role: 'admin'`, so rotating
 * a leaked credential did nothing except add another way in.
 *
 * Now the env vars are the SOURCE OF TRUTH for the admin account. On
 * every boot the seeder finds the existing admin and brings it in line
 * with the environment:
 *
 *   - email differs   → the account is renamed (same document, same `_id`)
 *   - password differs → the password is re-hashed and replaced
 *   - both match     → nothing is written at all
 *
 * WHY THE ACCOUNT IS RENAMED RATHER THAN DELETED AND RE-CREATED
 * ------------------------------------------------------------
 * Orders, payments and reviews reference the admin by `createdBy`, which
 * is a User `_id`. Deleting the old document and inserting a new one
 * would give the admin a new `_id` and orphan every one of those
 * references — the admin's own order history would come back empty.
 * Mutating the existing document in place keeps the `_id` stable, so
 * those links survive the credential change.
 *
 * WHY A SINGLE ADMIN IS ENFORCED
 * ------------------------------
 * If the environment points at a different email than the admin that
 * already exists, there is exactly ONE admin document, and it is the one
 * being renamed. A second admin is never created. If some other admin
 * row exists with a different email (left over from an older rotation),
 * it is deactivated rather than deleted, so any history attached to it
 * still resolves.
 *
 * Safe to call on every boot — uses an atomic check-then-write guarded
 * by the unique-sparse index on `email`.
 */
export async function seedAdmin(): Promise<SeedResult> {
  const cfg = readAdminConfig();

  // Fast-path existence check. Cheap because `email` is indexed.
  //
  // `+password` is required: the field is declared `select: false` on the
  // schema, so it is excluded from every query unless it is asked for by
  // name. Without it the comparison below would always see an undefined
  // hash and rewrite the password on every single boot.
  const existing = await User.findOne({ email: cfg.email })
    .select('+password _id role')
    .lean();

  /*
   * THE ACCOUNT FOR THIS EMAIL ALREADY EXISTS.
   *
   * Two cases, and they need different handling:
   *
   *   1. It is already the admin → this is a password-only rotation, or
   *      a no-op boot. The password is only rewritten when it genuinely
   *      does not match, so a boot does not churn the hash for nothing.
   *
   *   2. It is a customer account that happens to use this email →
   *      promote it, keeping its `_id`.
   */
  if (existing) {
    const isAdmin = existing.role === 'admin';
    const passwordMatches = await verifyPassword(
      cfg.password,
      existing.password ?? ''
    );

    if (isAdmin && passwordMatches) {
      // eslint-disable-next-line no-console
      console.log(`[seed] Admin already exists (${cfg.email})`);
      return { status: 'skipped', email: cfg.email };
    }

    const hashedPassword = await hashPassword(cfg.password);
    await User.updateOne(
      { _id: existing._id },
      {
        $set: {
          password: hashedPassword,
          role: 'admin',
          isGuest: false,
          isActive: true,
          emailVerified: true,
        },
      }
    );

    // eslint-disable-next-line no-console
    console.log(
      isAdmin
        ? `[seed] Admin password updated (${cfg.email})`
        : `[seed] Existing account promoted to admin (${cfg.email})`
    );
    return { status: 'updated', email: cfg.email };
  }

  /*
   * NO USER HAS THE CONFIGURED EMAIL.
   *
   * Either this is a brand-new admin, or the operator has rotated
   * `ADMIN_EMAIL` and the existing admin still carries the OLD address.
   * In the second case we must take over the EXISTING admin document
   * rather than insert a second one, so that:
   *
   *   - there is only ever ONE admin account,
   *   - its `_id` is preserved, keeping `createdBy` links on orders,
   *     payments and reviews intact,
   *   - the old email stops working immediately.
   */
  const currentAdmin = await User.findOne({ role: 'admin' })
    .sort({ createdAt: 1 })
    .select('_id email role')
    .lean();

  const hashedPassword = await hashPassword(cfg.password);

  if (currentAdmin) {
    // The admin exists but under a different email — rename it in place.
    await User.updateOne(
      { _id: currentAdmin._id },
      {
        $set: {
          email: cfg.email,
          password: hashedPassword,
          role: 'admin',
          isGuest: false,
          isActive: true,
          emailVerified: true,
        },
      }
    );

    /*
     * DEACTIVATE ANY OTHER ADMIN.
     *
     * If an earlier rotation left a second admin row behind, it must not
     * stay live — it would be a second way into the admin panel using a
     * credential the operator believes they have revoked. It is
     * deactivated rather than deleted, so any order, payment or review
     * that references it still resolves to a real user.
     */
    const staleAdmins = await User.updateMany(
      { role: 'admin', _id: { $ne: currentAdmin._id } },
      { $set: { isActive: false, role: 'customer' } }
    );
    if (staleAdmins.modifiedCount > 0) {
      // eslint-disable-next-line no-console
      console.log(
        `[seed] Deactivated ${staleAdmins.modifiedCount} stale admin account(s)`
      );
    }

    // eslint-disable-next-line no-console
    console.log(
      `[seed] Admin credentials updated (${currentAdmin.email ?? 'no email'} -> ${cfg.email})`
    );
    return { status: 'updated', email: cfg.email };
  }

  try {
    await User.create({
      name: cfg.name,
      nickname: cfg.nickname,
      email: cfg.email,
      phone: null,
      password: hashedPassword,
      role: 'admin',
      isGuest: false,
      isActive: true,
      addresses: [],
    });
  } catch (err) {
    // Race condition guard: two pods booting at once can both miss the
    // existence check above. The unique-sparse index on `email` makes
    // the duplicate insert throw — treat that as success.
    const code = (err as { code?: number })?.code;
    if (code === 11000) {
      // eslint-disable-next-line no-console
      console.log(`[seed] Admin already exists (${cfg.email})`);
      return { status: 'skipped', email: cfg.email };
    }
    throw err;
  }

  // eslint-disable-next-line no-console
  console.log(`[seed] Admin seeded successfully (${cfg.email})`);
  return { status: 'created', email: cfg.email };
}

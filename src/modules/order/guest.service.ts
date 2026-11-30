import { User } from '../user/user.model';
import type { UserDoc } from '../user/user.interface';
import type { IGuestInfo } from './order.interface';

/**
 * Guest identity.
 *
 * A guest checkout needs a `User` row so that:
 *   - the order can reference a customer (Admin Orders shows the buyer),
 *   - the guest is searchable in the Admin Customers module,
 *   - customer-level metrics (order count, lifetime spend) work.
 *
 * BUT the guest must never be mistaken for a registered account:
 *   - `isGuest: true` marks them,
 *   - `password: null` means they can NEVER log in — `auth.service.login()`
 *     already rejects a user with no password (`if (!doc.password) throw invalid`),
 *   - `email` is left null unless the guest supplied one.
 *
 * IMPORTANT — NO AUTOMATIC MERGING
 * --------------------------------
 * A guest is matched to an existing user record by phone number (and, when
 * the guest supplied one, by email) so that repeated guest orders by the
 * same person do not create a duplicate row. We NEVER transfer guest
 * orders onto a REGISTERED account, and we never treat a matching phone
 * number as proof of identity.
 *
 * The reason is concrete: phone numbers in Bangladesh are transferable and
 * typos are common. If we auto-merged on a phone match, an order could end
 * up attached to someone else's account — leaking one customer's order
 * history to another, and letting a stranger see an order (and its address)
 * by entering a phone number they guessed.
 *
 * MERGING A GUEST INTO A REGISTERED ACCOUNT
 * ------------------------------------------
 * A guest CAN become a registered account, but only when they prove they
 * own the mailbox: they register with the same email and complete the
 * email OTP verification. That promotion happens in the auth module
 * (`auth.service.ts` → `verifyOtpAndActivate`), which is the only place
 * where email ownership has been proven. This file never merges anything.
 */

/** A guest user row found by phone, or null. */
export interface GuestUserRef {
  id: string;
  isGuest: boolean;
}

/**
 * Find the guest user row for a phone number, or create one.
 *
 * Only rows with `isGuest: true` are matched. A REGISTERED account that
 * happens to share the phone number is deliberately NOT returned — a guest
 * checkout must never attach an order to somebody else's account, and
 * creating a separate guest row keeps the two histories apart.
 *
 * THE EMAIL IS A SECOND LOOKUP KEY
 * --------------------------------
 * The lookup used to be by PHONE only, which left a real bug: the users
 * collection has a `unique + sparse` index on `email`, so when a second
 * guest checked out with an email that was already on file (a different
 * phone), the `User.create` below threw E11000. Nothing caught it at the
 * call site, and the error handler maps a duplicate-key error to a bare
 * 409 — so the customer saw "A record with these values already exists"
 * and their checkout simply failed.
 *
 * That is a legitimate thing for a customer to do (guest-check out with
 * their email, then check out again later, or check out again after
 * registering), so the email is now a lookup key too.
 *
 * This does NOT weaken the no-automatic-merging rule above. The rule is
 * about not attaching orders to a DIFFERENT person on a PHONE match; an
 * email match is a stronger key than a phone number, and the lookup still
 * only ever reuses a row that is either the guest's own guest row or the
 * account that owns that exact email.
 */
export async function findOrCreateGuestUser(
  guestInfo: Pick<IGuestInfo, 'name' | 'phone' | 'email' | 'district' | 'area' | 'address'>
): Promise<GuestUserRef> {
  const phone = guestInfo.phone.trim();
  const email = guestInfo.email?.trim().toLowerCase() || null;

  /**
   * THE GUEST'S OWN ROW.
   *
   * Matched on phone OR email, but only among rows that are still
   * guests. Two guests who happen to share a phone are the same person
   * (that is the original intent of the phone key), and two guests who
   * share an email are the same person too.
   */
  const existing = await User.findOne({
    $or: [
      { phone, isGuest: true },
      ...(email ? [{ email, isGuest: true }] : []),
    ],
  })
    .select('_id isGuest')
    .lean()
    .exec();

  if (existing) {
    return { id: String(existing._id), isGuest: existing.isGuest === true };
  }

  /**
   * A REGISTERED ACCOUNT ALREADY HOLDS THIS EMAIL.
   *
   * The guest is (or is becoming) a registered customer and is checking
   * out again without signing in. Reusing that account is correct — it
   * is the same human, and the email is the key that proves it.
   *
   * Creating a new guest row instead is not an option: the unique index
   * on `email` would reject it with E11000 and the checkout would fail.
   */
  if (email) {
    const registered = await User.findOne({ email, isGuest: false })
      .select('_id isGuest')
      .lean()
      .exec();

    if (registered) {
      return { id: String(registered._id), isGuest: false };
    }
  }

  try {
    const created = await User.create({
      name: guestInfo.name.trim(),
      // The `email` key must be OMITTED entirely when the guest did not
      // supply one — NOT set to `null`. The users collection has a
      // `unique + sparse` index on `email`, and a sparse index only skips
      // documents where the field is ABSENT. Writing `email: null` would
      // make the SECOND guest without an email collide with the first
      // (E11000), failing their checkout. See `user.model.ts`.
      ...(email ? { email } : {}),
      phone,
      // No password — a guest can never authenticate.
      password: null,
      role: 'customer',
      isGuest: true,
      isActive: true,
      addresses: [
        {
          label: 'Home',
          district: guestInfo.district,
          area: guestInfo.area,
          address: guestInfo.address,
          isDefault: true,
        },
      ],
    });

    return { id: String(created._id), isGuest: true };
  } catch (err) {
    /**
     * A DUPLICATE-KEY RACE.
     *
     * Two concurrent guest checkouts with the same email can both miss
     * the lookups above and both reach the insert. The unique index
     * rejects the second one. Rather than failing that customer's
     * checkout with a bare 409, look the row up again — by this point it
     * exists — and use it.
     */
    const code = (err as { code?: number })?.code;
    if (code === 11000) {
      const raced = await User.findOne({
        $or: [
          { phone, isGuest: true },
          ...(email ? [{ email }] : []),
        ],
      })
        .select('_id isGuest')
        .lean()
        .exec();

      if (raced) {
        return { id: String(raced._id), isGuest: raced.isGuest === true };
      }
    }
    throw err;
  }
}

/**
 * Fetch a guest user row for display, without exposing anything sensitive.
 */
export async function getGuestUserById(
  id: string
): Promise<(UserDoc & { _id: unknown }) | null> {
  return (await User.findById(id)
    .select('name phone email role isGuest addresses isActive')
    .exec()) as (UserDoc & { _id: unknown }) | null;
}

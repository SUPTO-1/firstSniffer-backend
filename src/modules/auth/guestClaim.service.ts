import { User } from '../user/user.model';
import { Order } from '../order/order.model';
import { normalizeEmail } from './otpChallenge.service';

/**
 * The guest-account claim.
 *
 * THE PROBLEM
 * ------------
 * A guest checkout creates a `User` row (`isGuest: true`, no password) so
 * the order can reference a buyer. That row carries the email the guest
 * typed at checkout — but it is NOT an account: nobody can log in with it.
 *
 * When such a customer later tried to register with that same email they
 * were told "An account with this email already exists" and were stuck.
 * The guest row defaulted to `emailVerified: true`, so it was
 * indistinguishable from a real account.
 *
 * THE RULE
 * --------
 * A guest order may only be claimed by someone who has PROVED they own
 * the mailbox — i.e. who has completed the email OTP verification. This
 * is the whole point: `guest.service.ts` refuses to merge guest orders on
 * a PHONE match, because Bangladeshi phone numbers are transferable and
 * typo-prone, and an order attached to the wrong person leaks one
 * customer's order history (and address) to another.
 *
 * An email match backed by a verified OTP is a strictly stronger proof
 * than a phone match, which is why this is safe where phone-merging is
 * not.
 *
 * WHAT MOVES AND WHAT DOES NOT
 * -----------------------------
 * MOVED:   `order.customer` is repointed at the promoted account.
 * KEPT:    `order.guestInfo` — the immutable snapshot of what the
 *          shopper typed. The confirmation and status emails read the
 *          snapshot FIRST (`orderConfirmation.service.ts`,
 *          `orderStatus.service.ts`), so clearing it would break the
 *          emails that tell the customer their order is on its way.
 * KEPT:    `order.publicToken` — the anonymous tracking capability the
 *          receipt page depends on.
 */

/**
 * Count the guest orders waiting for an email address.
 *
 * Used to tell the customer what is about to happen, before they enter
 * the code. It is deliberately the SAME query the transfer uses, so the
 * number the customer is shown is the number they actually get.
 */
export async function countGuestOrdersForEmail(email: string): Promise<number> {
  const address = normalizeEmail(email);
  if (!address) return 0;

  return Order.countDocuments({ 'guestInfo.email': address });
}

/**
 * Move every guest order for an email onto an account.
 *
 * CALLED ONLY AFTER THE EMAIL HAS BEEN VERIFIED.
 *
 * The match is on `guestInfo.email` rather than on the order's `customer`
 * ref, because the same email can sit on more than one guest row (guests
 * are matched by phone, so two guests with the same email and different
 * phones create two rows). Matching on the email therefore collects
 * ALL of that person's orders, whichever guest row happens to own them.
 *
 * THE COUNT IS THE POINT
 * ---------------------
 * The number returned is how many orders now belong to this account. It
 * is counted by asking the collection for the orders that carry this
 * email, NOT by reading `updateMany`'s `modifiedCount`.
 *
 * That distinction matters because the account is PROMOTED IN PLACE —
 * it keeps the `_id` of the guest row it replaces. So the orders that
 * were already attached to that guest row are, after the promotion,
 * already attached to the account: a `customer: { $ne: accountId }`
 * guard would match nothing, and `modifiedCount` would report zero
 * even though the customer has just gained their order history.
 *
 * The count is therefore "orders carrying this email", which is exactly
 * what the customer is being told — and it is stable, so running the
 * transfer twice reports the same number rather than zero the second
 * time.
 *
 * Returns the number of orders now owned by the account.
 */
export async function transferGuestOrdersToAccount(
  email: string,
  accountId: string
): Promise<number> {
  const address = normalizeEmail(email);
  if (!address || !accountId) return 0;

  await Order.updateMany(
    { 'guestInfo.email': address },
    { $set: { customer: accountId } }
  );

  return Order.countDocuments({ 'guestInfo.email': address });
}

/**
 * Deactivate the DUPLICATE guest rows that share a verified email.
 *
 * Two guest rows can end up with the same email: guests are matched by
 * PHONE, so a second guest checking out with the same email and a
 * different phone creates a second row. (That is now prevented at
 * checkout — `findOrCreateGuestUser` matches on email too — but rows
 * created before that fix, or by a race, can still exist.)
 *
 * When one of those rows is promoted to a registered account, the others
 * must not stay live: they are the same person, and leaving them active
 * would leave several half-accounts behind one email address.
 *
 * They are DEACTIVATED, never deleted. Orders and reviews reference
 * users by id, so deleting a user would orphan those references, and the
 * admin customer list would lose the record of the purchase.
 */
export async function deactivateDuplicateGuestRows(
  email: string,
  keepUserId: string
): Promise<number> {
  const address = normalizeEmail(email);
  if (!address || !keepUserId) return 0;

  const result = await User.updateMany(
    { email: address, _id: { $ne: keepUserId } },
    { $set: { isActive: false } }
  );

  return result.modifiedCount ?? 0;
}

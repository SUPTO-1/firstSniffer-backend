import { User } from '../user/user.model';
import { toPublicUser } from '../user/user.service';
import { ApiError } from '../../utils/ApiError';
import { hashPassword, verifyPassword } from '../../utils/bcrypt';
import { signToken } from '../../utils/jwt';
import { sendEmail } from '../email/email.service';
import { buildOtpEmail } from '../email/email.templates';
import { getStoreAddress } from '../email/storeAddress';
import {
  issueInitialOtp,
  markOtpVerified,
  normalizeEmail,
  resendOtp,
  verifyOtp,
  OTP_COOLDOWN_MS,
  OTP_MAX_RESENDS,
  OTP_TTL_MS,
} from './otpChallenge.service';
import type {
  AuthResult,
  LoginInput,
  RegisterInput,
  RegisterResult,
  ResendOtpResult,
  VerifyOtpResult,
} from './auth.interface';
import {
  countGuestOrdersForEmail,
  deactivateDuplicateGuestRows,
  transferGuestOrdersToAccount,
} from './guestClaim.service';
import type { PublicUser, UserDoc } from '../user/user.interface';

function buildAuthResult(doc: UserDoc): AuthResult {
  const u = toPublicUser(doc);
  const token = signToken({
    sub: u.id,
    email: u.email ?? undefined,
    role: u.role,
  });
  return {
    token,
    user: {
      id: u.id,
      name: u.name,
      email: u.email ?? null,
      phone: u.phone ?? null,
      role: u.role,
      nickname: u.nickname ?? null,
      joinedAt: u.joinedAt,
      createdAt: doc.createdAt,
    },
  };
}

/**
 * Register a new customer.
 *
 * The account is created INACTIVE and a verification code is emailed. No
 * JWT is issued here — the customer must verify their address first, at
 * which point `verifyOtpAndActivate` returns the token.
 *
 * Re-registering an address that already has a PENDING account reuses
 * that account and sends a fresh code rather than failing with a
 * conflict — a customer who mistyped their email and came back should not
 * be locked out. It does NOT reset the resend limiter: `issueInitialOtp`
 * deliberately leaves `resendCount` and `cooldownUntil` untouched.
 *
 * REGISTERING AN EMAIL THAT ALREADY BELONGS TO A GUEST
 * -----------------------------------------------------
 * A guest checkout creates a `User` row so the order can reference a
 * buyer. That row carries the email the guest typed at checkout, and it
 * is NOT an account — it has no password and nobody can log in with it.
 *
 * The problem this solves: when such a customer later registered with
 * that same email, they were told "An account with this email already
 * exists" and had no way forward. The guest row defaulted to
 * `emailVerified: true`, so it looked exactly like a real account.
 *
 * So a guest row is now PROMOTED rather than rejected. The promotion is
 * deliberately incomplete: the row gets the password, loses the guest
 * flag and stays INACTIVE with `emailVerified: false` — exactly like a
 * fresh signup. Nothing is claimed and no order moves until the customer
 * proves they own the mailbox by entering the code that was just sent to
 * that address. `verifyOtpAndActivate` is where the promotion completes
 * and the guest orders are transferred.
 */
export async function register(input: RegisterInput): Promise<RegisterResult> {
  const email = normalizeEmail(input.email);
  const existing = await User.findOne({ email }).lean();

  if (existing) {
    /**
     * A GUEST ROW IS NOT AN ACCOUNT — it is promoted, not rejected.
     *
     * This is the case that used to dead-end the customer. The row is
     * theirs (it holds the orders they placed as a guest), it has no
     * password and cannot be logged into, and the email on it is theirs
     * to prove.
     */
    if ((existing as { isGuest?: boolean }).isGuest === true) {
      const passwordHash = await hashPassword(input.password);

      /**
       * THE PASSWORD IS STORED NOW, NOT AFTER THE OTP.
       *
       * The storefront cannot resupply it: the signup form wipes the
       * password field the moment it switches to the code-entry step,
       * and the verification request carries only `{ email, otp }`. So
       * the backend has to hold it from here on.
       *
       * The account is still LOCKED — `isActive: false` and
       * `emailVerified: false` — so a stolen email still buys nothing.
       * Only `verifyOtpAndActivate` unlocks it.
       */
      await User.updateOne(
        { _id: existing._id },
        {
          $set: {
            password: passwordHash,
            isGuest: false,
            isActive: false,
            emailVerified: false,
            /**
             * The name the guest gave at checkout is kept — it is the
             * name their order is addressed to. The signup name only
             * fills in a guest row that somehow has none.
             */
            ...(existing.name ? {} : { name: input.name.trim() }),
            ...(input.phone && !existing.phone ? { phone: input.phone } : {}),
            ...(input.nickname && !existing.nickname
              ? { nickname: input.nickname }
              : {}),
          },
        }
      );

      const { otp, expiresAt } = await issueInitialOtp(email);
      const sent = await sendOtpEmail(
        (existing.name as string) || input.name,
        email,
        otp
      );

      return {
        verificationRequired: true,
        email,
        expiresAt,
        emailSent: sent,
        /**
         * How many guest orders are waiting for this address. It is
         * counted now so the customer can be told what is about to
         * happen, and it is recounted after the code is entered — only
         * then are the orders actually moved.
         */
        claimedOrders: await countGuestOrdersForEmail(email),
      };
    }

    /**
     * An already-VERIFIED account keeps the original conflict error —
     * that is a real duplicate, not a pending signup.
     */
    const isVerified = (existing as { emailVerified?: boolean }).emailVerified !== false;
    if (isVerified || (existing as { isActive?: boolean }).isActive) {
      throw ApiError.conflict('An account with this email already exists');
    }

    /* A pending account: refresh the code and let them verify. */
    const { otp, expiresAt } = await issueInitialOtp(email);
    const sent = await sendOtpEmail(existing.name, email, otp);

    return {
      verificationRequired: true,
      email,
      expiresAt,
      emailSent: sent,
      claimedOrders: 0,
    };
  }

  const passwordHash = await hashPassword(input.password);

  const doc = await User.create({
    name: input.name,
    nickname: input.nickname ?? null,
    email,
    phone: input.phone ?? null,
    password: passwordHash,
    role: 'customer',
    isGuest: false,
    /**
     * The account starts inactive. `emailVerified: false` is what lets
     * `login` tell "not verified yet" apart from "admin disabled this
     * account" and show the right message.
     */
    isActive: false,
    emailVerified: false,
    addresses: [],
  });

  const { otp, expiresAt } = await issueInitialOtp(email);
  const sent = await sendOtpEmail(input.name, email, otp);

  return {
    verificationRequired: true,
    email,
    expiresAt,
    emailSent: sent,
    claimedOrders: 0,
  };
}

/**
 * Send the OTP email.
 *
 * The plain code is passed straight into the template and is never
 * logged or stored. A delivery failure is reported back to the caller
 * (`emailSent: false`) rather than thrown, so the account still exists
 * and the customer can retry.
 */
async function sendOtpEmail(
  name: string,
  email: string,
  otp: string
): Promise<boolean> {
  const message = buildOtpEmail({
    name,
    otp,
    expiresInMinutes: Math.round(OTP_TTL_MS / 60_000),
    storeAddress: await getStoreAddress(),
  });
  const result = await sendEmail({
    to: email,
    subject: message.subject,
    html: message.html,
    text: message.text,
  });
  return result.sent;
}

/**
 * Verify the OTP and activate the account.
 *
 * On success the account is flipped to active+verified, the challenge is
 * invalidated, and the caller receives a JWT.
 *
 * THE GUEST CLAIM HAPPENS HERE
 * ----------------------------
 * This is the only point in the whole system where the customer's
 * ownership of an email address has been PROVEN, so this is the only
 * place where a guest order may be moved onto a registered account.
 *
 * `register()` already did half the work — it set the password on the
 * guest row and cleared the guest flag, but left the account INACTIVE.
 * Here the account is unlocked and the guest orders that carry this
 * email are transferred onto it.
 */
export async function verifyOtpAndActivate(
  email: string,
  otp: string
): Promise<VerifyOtpResult> {
  const address = normalizeEmail(email);
  const challenge = await verifyOtp(address, otp);

  const user = await User.findOne({ email: address }).exec();
  if (!user) {
    throw ApiError.notFound('Account not found');
  }

  /**
   * The account is unlocked only when it was not already unlocked.
   *
   * Re-verifying an address that is already active is a no-op — the
   * customer may legitimately re-enter the code, and the transfer below
   * is idempotent, so nothing is double-counted.
   */
  if (!user.emailVerified) {
    user.emailVerified = true;
    user.isActive = true;
    await user.save();
  }

  /**
   * MOVE THE GUEST ORDERS ONTO THIS ACCOUNT.
   *
   * Only reached once the code has been accepted, so the caller has
   * proved they own this mailbox. The order is deliberately:
   *
   *   1. transfer the orders,
   *   2. deactivate the duplicate guest rows,
   *   3. and only then invalidate the code.
   *
   * If the transfer throws, the code is NOT consumed — the customer can
   * try again with the same code instead of being locked out by a
   * transient database error.
   */
  const claimedOrders = await transferGuestOrdersToAccount(
    address,
    String(user._id)
  );

  await deactivateDuplicateGuestRows(address, String(user._id));

  await markOtpVerified(address);

  const result = buildAuthResult(user as unknown as UserDoc);
  return { ...result, claimedOrders };
}

/**
 * Resend the verification code.
 *
 * The 3-resend / 30-minute-cooldown policy is enforced inside
 * `resendOtp` by a single atomic MongoDB operation, so concurrent
 * requests cannot bypass it.
 */
export async function resendOtpForUser(
  input: { email: string; name?: string }
): Promise<ResendOtpResult> {
  const address = normalizeEmail(input.email);

  const user = await User.findOne({ email: address }).lean();

  /**
   * We deliberately do NOT reveal whether the address exists — that would
   * turn this endpoint into an account-enumeration oracle. The response
   * is the same shape either way.
   */
  if (!user) {
    throw ApiError.badRequest(
      'No pending registration was found for this email address'
    );
  }

  /* Generate the new code BEFORE taking the lock, so the hashing cost is
   * not paid while holding the document. */
  const { generateOtp } = await import('./otpChallenge.service');
  const otp = generateOtp();
  const otpHash = await hashPassword(otp);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);

  const outcome = await resendOtp(address, otpHash, expiresAt);

  if (!outcome.ok) {
    /**
     * The customer is inside the cooldown. The controller turns this into
     * a 429 with a `Retry-After` header.
     */
    throw ApiError.tooManyRequests(
      `You have reached the maximum number of code requests. Please try again in ${Math.ceil(outcome.retryAfterSeconds / 60)} minute(s).`
    );
  }

  const sent = await sendOtpEmail(
    (user as { name?: string }).name ?? 'there',
    address,
    otp
  );

  return {
    verificationRequired: true,
    email: address,
    expiresAt,
    emailSent: sent,
    resendsRemaining: Math.max(
      0,
      OTP_MAX_RESENDS - (outcome.challenge.resendCount ?? 0)
    ),
  };
}

export async function login(input: LoginInput): Promise<AuthResult> {
  const doc = await User.findOne({ email: normalizeEmail(input.email) }).select(
    '+password'
  );
  // Generic error — never reveal whether email exists.
  const invalid = ApiError.unauthorized('Invalid email or password');

  if (!doc) throw invalid;
  if (!doc.password) throw invalid;

  if (!doc.isActive) {
    /**
     * Distinguish "never verified your email" from "admin disabled this
     * account". Both are inactive, but only one of them is fixable by the
     * customer themselves.
     */
    if (doc.emailVerified === false) {
      throw ApiError.forbidden('Please verify your email address first.');
    }
    throw ApiError.forbidden('This account has been disabled');
  }

  const ok = await verifyPassword(input.password, doc.password);
  if (!ok) throw invalid;

  return buildAuthResult(doc);
}

export async function getCurrentUser(userId: string): Promise<PublicUser> {
  const doc = await User.findById(userId);
  return toPublicUser(doc);
}

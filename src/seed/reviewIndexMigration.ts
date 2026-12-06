/**
 * One-off index repair for the `reviews` collection.
 *
 * WHY THIS EXISTS
 * ---------------
 * The `reviews` collection used to enforce "one review per product per
 * customer" with a compound index `{ product: 1, customer: 1 }`. That rule
 * was replaced by the server-computed `dedupeKey` — one plain unique index
 * on a single string — but the OLD INDEX WAS NEVER DROPPED. MongoDB keeps
 * an index until something drops it, and Mongoose only CREATES indexes; it
 * never removes ones the schema no longer declares. `autoIndex` is also off
 * in production, so nothing there would clean it up either.
 *
 * WHY IT NOW MATTERS
 * ------------------
 * A GLOBAL review has no product. It has no customer either — an admin can
 * record a WhatsApp testimonial from someone who never signed in — so the
 * row is stored as `{ product: null, customer: null }`. The legacy compound
 * index has no `sparse` option, so MongoDB indexes the explicit `null`s,
 * and the SECOND customerless global review collides on it:
 *
 *     E11000 duplicate key error collection: reviews
 *       index: product_1_customer_1 dup key: { product: null, customer: null }
 *
 * The admin then sees "You have already posted a review", which is wrong:
 * the rule that index enforced was for PRODUCT reviews, and a customerless
 * global review has no identity to police.
 *
 * The `dedupeKey` unique index is the real rule now, and it covers every
 * case:
 *
 *   - product review                → `p:<orderId>:<productId>:<size>`
 *   - global review WITH a customer → `g:<customerId>`
 *   - global review WITHOUT one     → `g:anon:<uuid>` (a throwaway key)
 *
 * DESIGN RULES
 * ------------
 *  - IDEMPOTENT. It checks before dropping, so re-running is a no-op.
 *  - NON-DESTRUCTIVE. It drops an INDEX, never a document.
 *  - SAFE TO FAIL. A failure is logged and swallowed — the app must still
 *    boot if the database user lacks index privileges.
 */

import { Review } from '../modules/review/review.model';

/** The legacy compound index that must go. */
const LEGACY_INDEX = 'product_1_customer_1';

/**
 * Drops the legacy `{ product, customer }` compound index and makes sure
 * the real `dedupeKey` unique index exists.
 *
 * Safe to call on every boot: it inspects the current indexes first and
 * only acts on what is actually there.
 */
export async function repairReviewIndexes(): Promise<void> {
  try {
    const indexes = await Review.collection.indexes();

    if (indexes.some((ix) => ix.name === LEGACY_INDEX)) {
      await Review.collection.dropIndex(LEGACY_INDEX);
      // eslint-disable-next-line no-console
      console.log(
        `[reviews] dropped the legacy ${LEGACY_INDEX} index — a customerless global review used to collide on it`
      );
    }

    /**
     * `autoIndex` is off in production, so the real rule's index has to
     * be created explicitly. `createIndex` on an existing index with the
     * same name and options is a no-op.
     */
    const hasDedupe = indexes.some((ix) => ix.name === 'dedupeKey_1');
    if (!hasDedupe) {
      await Review.collection.createIndex(
        { dedupeKey: 1 },
        { unique: true, name: 'dedupeKey_1' }
      );
      // eslint-disable-next-line no-console
      console.log('[reviews] created the dedupeKey_1 unique index');
    }
  } catch (err) {
    /**
     * A failure here must NOT stop the app from booting — the reviews
     * feature is not worth taking the whole API down for. The index is
     * repaired either way by the CLI script:
     *
     *   npx ts-node --transpile-only src/seed/fixReviewIndexes.cli.ts
     */
    // eslint-disable-next-line no-console
    console.error('[reviews] index repair failed:', err);
  }
}

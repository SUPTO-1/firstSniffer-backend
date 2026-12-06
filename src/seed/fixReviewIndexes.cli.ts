/**
 * One-off index repair.
 *
 * The `reviews` collection used to enforce "one review per product per
 * customer" with a compound index `{ product: 1, customer: 1 }`. That rule
 * was replaced by the server-computed `dedupeKey` (a plain unique index on
 * one string), but the OLD INDEX WAS NEVER DROPPED — MongoDB keeps an index
 * until something drops it, and Mongoose only creates indexes, it never
 * removes ones the schema no longer declares.
 *
 * WHY IT NOW MATTERS
 * ------------------
 * A GLOBAL review has no product. It has no customer either (an admin can
 * record a WhatsApp testimonial from someone who never signed in), so the
 * row is stored as `{ product: null, customer: null }`. The legacy compound
 * index has no `sparse` option, so MongoDB indexes the explicit `null`s —
 * and the SECOND customerless global review collides on it with
 *
 *     E11000 duplicate key error collection: reviews
 *       index: product_1_customer_1 dup key: { product: null, customer: null }
 *
 * The admin then sees "You have already posted a review", which is
 * completely wrong: the rule that index enforced was for PRODUCT reviews,
 * and a customerless global review has no identity to police.
 *
 * The fix is to drop the legacy index. The `dedupeKey` unique index is the
 * real rule now, and it handles every case:
 *
 *   - product review → `p:<orderId>:<productId>:<size>`
 *   - global review with a customer → `g:<customerId>`
 *   - global review without a customer → `g:anon:<uuid>` (a throwaway key)
 *
 *   npx ts-node --transpile-only src/seed/fixReviewIndexes.cli.ts
 *
 * ⚠️ Safe to run more than once — it checks before dropping.
 */

import { connectDatabase, disconnectDatabase } from '../config/database';
import { Review } from '../modules/review/review.model';

/** The legacy compound index that must go. */
const LEGACY_INDEX = 'product_1_customer_1';

async function main(): Promise<void> {
  await connectDatabase();
  try {
    /* eslint-disable no-console */
    console.log('[index] reviews indexes BEFORE:');
    const before = await Review.collection.indexes();
    for (const ix of before) {
      console.log(
        `  ${ix.name}: ${JSON.stringify(ix.key)} unique=${ix.unique} sparse=${ix.sparse}`
      );
    }

    if (before.some((ix) => ix.name === LEGACY_INDEX)) {
      await Review.collection.dropIndex(LEGACY_INDEX);
      console.log(`[index] dropped ${LEGACY_INDEX}`);
    } else {
      console.log(`[index] ${LEGACY_INDEX} not present — nothing to drop`);
    }

    /**
     * Make sure the REAL rule — the unique `dedupeKey` — exists. It is
     * declared on the schema, but `autoIndex` is OFF in production, so it
     * has to be created explicitly.
     */
    await Review.collection.createIndex(
      { dedupeKey: 1 },
      { unique: true, name: 'dedupeKey_1' }
    );
    console.log('[index] created dedupeKey_1 (unique)');

    console.log('\n[index] reviews indexes AFTER:');
    for (const ix of await Review.collection.indexes()) {
      console.log(
        `  ${ix.name}: ${JSON.stringify(ix.key)} unique=${ix.unique} sparse=${ix.sparse}`
      );
    }
    /* eslint-enable no-console */
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  /* eslint-disable no-console */
  console.error('[index] failed:', err);
  /* eslint-enable no-console */
  process.exit(1);
});

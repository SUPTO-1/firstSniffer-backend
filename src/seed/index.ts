import { seedAdmin, type SeedResult } from './admin.seed';
import { repairReviewIndexes } from './reviewIndexMigration';

/**
 * Single entry-point that runs every registered seeder.
 * New seeders (e.g. catalog categories, demo data) should be added here.
 */
export async function runSeeders(): Promise<SeedResult[]> {
  const results: SeedResult[] = [];
  results.push(await seedAdmin());
  /**
   * Index repairs run alongside the seeders so a deployment always lands
   * on the correct indexes. They are idempotent and never touch data.
   */
  await repairReviewIndexes();
  return results;
}

export type { SeedResult };

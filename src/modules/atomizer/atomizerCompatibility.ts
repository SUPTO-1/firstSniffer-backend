import type { IAtomizerSize } from './atomizer.interface';

/**
 * ATOMIZER COMPATIBILITY
 * ======================
 *
 * Which bottles can hold which decant?
 *
 * THE DATA DOES NOT LINE UP
 * --------------------------
 * A product's selling sizes are a hard enum: `'3ml' | '5ml' | '10ml' |
 * '15ml' | '30ml'`. An atomizer's sizes are FREE TEXT — the schema
 * accepts any non-empty string up to 40 characters.
 *
 * And in practice they are written differently. As of the last check,
 * every atomizer in the database stores its capacity as a BARE NUMBER
 * (`"10"`), while the products store `"10ml"`. A plain string
 * comparison therefore matches NOTHING — not even for the 10ml bottle.
 *
 * So compatibility is resolved by MILLILITRES, never by string equality.
 * Both forms are accepted by the normaliser below.
 */

/**
 * The millilitres an atomizer size string denotes.
 *
 * Accepts `"10"`, `"10ml"`, `"10 ml"`, `"10ML"`. Returns 0 for
 * anything it cannot read.
 *
 * This deliberately does NOT reuse `sizeInMl` from `_shared/validation`:
 * that one is a hard map lookup on the exact product-size strings and
 * THROWS on anything else — including the atomizer sizes the database
 * actually contains.
 */
export function atomizerSizeInMl(size: string | null | undefined): number {
  if (!size) return 0;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:ml)?\s*$/i.exec(String(size));
  if (!match) return 0;
  const ml = Number(match[1]);
  return Number.isFinite(ml) ? ml : 0;
}

/**
 * The atomizer size entry that matches a product size, if any.
 *
 * The rule is MILLILITRE EQUALITY: the atomizer's size and the
 * product's size must denote the same number of millilitres.
 *
 * WHY EQUALITY AND NOT "CAPACITY >= FILL"
 * ----------------------------------------
 * A bottle of one capacity cannot hold a larger decant — a 10ml bottle
 * cannot hold 30ml of fragrance. A "capacity ≥ fill" rule would allow
 * exactly that, and would be a bug, not a feature.
 *
 * A rule of "the atomizer must offer a size at least as large" would
 * also be wrong here: the atomizer's `sizes[]` list is the set of
 * bottle sizes it COMES IN, not the capacities it can hold. The
 * database currently has no separate capacity field, so the only
 * meaningful relationship between the two collections is "these denote
 * the same number of millilitres".
 *
 * If the business later wants "a 30ml bottle may ship a 10ml decant in
 * a 30ml bottle", that is a NEW field on the atomizer (its capacity),
 * not a reinterpretation of this one.
 */
export function findCompatibleAtomizerSize(
  sizes: IAtomizerSize[] | undefined | null,
  productSize: string
): IAtomizerSize | null {
  if (!Array.isArray(sizes) || sizes.length === 0) return null;
  const target = atomizerSizeInMl(productSize);
  if (target <= 0) return null;

  for (const size of sizes) {
    if (atomizerSizeInMl(size?.size) === target) return size;
  }
  return null;
}

/**
 * Can this atomizer hold a decant of this product size?
 */
export function isAtomizerCompatible(
  sizes: IAtomizerSize[] | undefined | null,
  productSize: string
): boolean {
  return findCompatibleAtomizerSize(sizes, productSize) !== null;
}

/**
 * The add-on price for this atomizer at this product size.
 *
 * Returns 0 when the atomizer does not come in a compatible size — the
 * caller must treat that as "not selectable", never as "free".
 */
export function atomizerPriceForSize(
  sizes: IAtomizerSize[] | undefined | null,
  productSize: string
): number {
  const match = findCompatibleAtomizerSize(sizes, productSize);
  if (!match) return 0;
  const price = Number(match.additionalPrice);
  return Number.isFinite(price) && price > 0 ? price : 0;
}

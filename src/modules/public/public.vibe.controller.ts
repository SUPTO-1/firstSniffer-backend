import type { Request, Response } from 'express';
import type { PipelineStage } from 'mongoose';
import { Product } from '../product/product.model';
import { Note } from '../note/note.model';
import { Occasion } from '../occasion/occasion.model';
import { Weather } from '../weather/weather.model';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

/**
 * THE VIBE FACETS ENDPOINT
 * ------------------------
 * `GET /api/public/vibe-facets` powers the "Let's Match Your Vibe" section
 * on the landing page.
 *
 * WHY IT EXISTS
 * -------------
 * The section offers three groups of chips — Notes, Occasion, Weather. A
 * chip that no product carries is a dead end: the customer selects it and
 * gets an empty result. So the endpoint returns only the values that
 * actually have products, with a count of how many.
 *
 * WHY IT IS NOT THE EXISTING CATALOG ENDPOINTS
 * ----------------------------------------------
 * `GET /api/public/notes` returns EVERY note in the master collection,
 * including ones no product uses, and it returns them in three separate
 * lists (top/middle/base). The vibe section needs one FLAT list of the
 * notes that are in use, counted across all three layers.
 *
 * WHY IT IS NOT THE FACET-COUNTS ENDPOINT
 * -----------------------------------------
 * `GET /api/public/facet-counts` counts each facet against the OTHER
 * facets' filters — it answers "given the current shop filters, how many
 * products are in each note?" The vibe section has no filters applied yet
 * and needs the global picture.
 *
 * THE THREE AXES HAVE DIFFERENT SHAPES
 * -------------------------------------
 * Notes live in three arrays (`notes.top`, `notes.middle`, `notes.base`),
 * which are concatenated into ONE array before counting, so a note that is
 * "top" on one product and "base" on another counts BOTH products — once,
 * not twice.
 *
 * Occasions and weathers are single arrays (`occasions`, `weathers`), so
 * they are simply unwound.
 */

export interface VibeFacetOption {
  id: string;
  name: string;
  /** How many active products carry this value. */
  count: number;
}

export interface VibeFacets {
  notes: VibeFacetOption[];
  occasions: VibeFacetOption[];
  weathers: VibeFacetOption[];
}

/**
 * The visibility rules for a product that can appear in the section.
 *
 * The same rules the public listing uses: active, not soft-deleted.
 */
const ACTIVE_PRODUCTS = { isActive: true, deletedAt: null } as const;

/**
 * Count how many active products carry each value on one axis, then join
 * the master collection for the display name.
 *
 * Only values with a count above zero are returned — an unused value is a
 * chip that leads nowhere.
 *
 * @param model       The master MODEL to join against.
 * @param path        The Product path holding the ids (an array).
 * @param unwindAll   When true the path is an array of ARRAYS (the notes
 *                    case) and is concatenated first; when false it is a
 *                    plain array of ids.
 */
async function countAxis(
  model: { collection: { name: string } },
  path: string,
  unwindAll: boolean
): Promise<VibeFacetOption[]> {
  const stages: PipelineStage[] = [
    { $match: ACTIVE_PRODUCTS },
    {
      $project: {
        ids: unwindAll
          ? {
              $concatArrays: [
                { $ifNull: [`$${path}.top`, []] },
                { $ifNull: [`$${path}.middle`, []] },
                { $ifNull: [`$${path}.base`, []] },
              ],
            }
          : { $ifNull: [`$${path}`, []] },
      },
    },
    { $unwind: '$ids' },
    { $group: { _id: '$ids', count: { $sum: 1 } } },
    {
      $lookup: {
        /**
         * THE COLLECTION NAME, NOT THE MODEL NAME.
         *
         * Mongoose registers the model as `Note`, but the COLLECTION it
         * writes to is `notes` — the pluralised, lower-cased model name.
         * `$lookup.from` needs the collection name, so passing the model
         * name looks for a collection called `Note`, which does not
         * exist. The join then matches nothing, the `master` array comes
         * back empty, the `$unwind` drops every row, and the endpoint
         * returns three EMPTY lists — silently, with a 200.
         *
         * Reading the name off the model itself means it can never drift
         * from whatever the schema declares.
         */
        from: model.collection.name,
        localField: '_id',
        foreignField: '_id',
        as: 'master',
      },
    },
    /* An id with no master row, or an inactive one, must not appear. */
    { $unwind: '$master' },
    { $match: { 'master.isActive': true } },
    { $project: { _id: 0, id: { $toString: '$_id' }, name: '$master.name', count: 1 } },
  ];

  const rows = await Product.aggregate(stages).exec();

  return rows
    .map((row) => ({
      id: String(row.id ?? ''),
      name: String(row.name ?? ''),
      count: Number(row.count ?? 0),
    }))
    .filter((row) => row.id.length > 0 && row.name.length > 0 && row.count > 0)
    /**
     * SORTED BY HOW MANY PRODUCTS CARRY THE VALUE, DESCENDING.
     *
     * The list is a "top N" list: the storefront shows the first entries
     * and folds the rest away, so the order decides what the customer
     * actually sees. Alphabetical order put "Amber" above "Vanilla" purely
     * because of the first letter, which is no signal at all — a note that
     * only one product carries could sit above one that thirty carry, and
     * the customer's first screen would be full of dead ends.
     *
     * Sorting by the product count puts the notes that lead somewhere on
     * top: the ones a shopper can actually match a fragrance to.
     *
     * The name is the tie-break, so the order is stable across requests —
     * two notes with the same count always come back in the same order, and
     * the chips do not shuffle between page loads.
     */
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The master collections are read through their MODELS, and the join's
 * collection name is taken from the model itself.
 *
 * `Note`, `Occasion` and `Weather` are the registered model names — the
 * same names the Product schema refs point at. Their COLLECTION names
 * (`notes`, `occasions`, `weathers`) differ from the model names, which
 * is exactly the trap `countAxis` documents.
 */
export const listPublicVibeFacets = asyncHandler(
  async (_req: Request, res: Response) => {
    const [notes, occasions, weathers] = await Promise.all([
      countAxis(Note, 'notes', true),
      countAxis(Occasion, 'occasions', false),
      countAxis(Weather, 'weathers', false),
    ]);

    return sendResponse(res, {
      message: 'Vibe facets fetched',
      data: { notes, occasions, weathers } satisfies VibeFacets,
    });
  }
);

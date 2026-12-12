import mongoose from 'mongoose';
import zlib from 'node:zlib';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Product } from '../modules/product/product.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import { Brand } from '../modules/brand/brand.model';
import { Note } from '../modules/note/note.model';
import { Genre } from '../modules/genre/genre.model';
import { Season } from '../modules/season/season.model';
import { Occasion } from '../modules/occasion/occasion.model';
import { Weather } from '../modules/weather/weather.model';
import { Time } from '../modules/timeofday/time.model';
import { Atomizer } from '../modules/atomizer/atomizer.model';
import { Review } from '../modules/review/review.model';

/**
 * Shared Mongo-backed test harness.
 *
 * These are INTEGRATION tests, not mocks: the whole point of the master
 * prompt's filtering rule is that Mongo's query semantics are correct, and
 * `$in` vs implicit-AND behaviour can't be verified against a fake. A real
 * mongod is the only honest way to prove Test Cases A–E.
 *
 * Connection strategy — prefers an EXTERNAL mongod over booting a second one:
 *   1. `MONGODB_TEST_URI` if set (used by CI).
 *   2. The app's own `MONGODB_URI`, but rewritten to a throwaway
 *      `firstsniffer_test` database. Every test truncates its collections in
 *      `beforeEach`, so the dev/dev data is never at risk — but the database
 *      name still guarantees we can't clobber `firstsniffer` by accident.
 *   3. `MongoMemoryServer` as a last resort.
 *
 * Booting an in-memory server on this machine was the single biggest source of
 * flakiness (the mongod download + a second mongod process exhausted memory),
 * so option 2 is strongly preferred.
 */

let memoryServer: MongoMemoryServer | null = null;

const TEST_DB_NAME = 'firstsniffer_test';

function rewriteToTestDb(uri: string): string {
  try {
    const url = new URL(uri);
    url.pathname = `/${TEST_DB_NAME}`;
    // Docker publishes Mongo on IPv4 only; on Node 18+ `localhost` resolves to
    // ::1 first and the connection dies with `ServerSelectionError ... [::1]`.
    // Pin to 127.0.0.1 so server selection succeeds.
    if (url.hostname === 'localhost' || url.hostname === '[::1]') {
      url.hostname = '127.0.0.1';
    }
    return url.toString();
  } catch {
    return uri;
  }
}

/** Boot (or connect to) Mongo and connect mongoose. Call once per test file. */
export async function connectTestDb(): Promise<void> {
  const external =
    process.env.MONGODB_TEST_URI ??
    (process.env.MONGODB_URI ? rewriteToTestDb(process.env.MONGODB_URI) : '');

  if (external) {
    await mongoose.connect(external, { dbName: TEST_DB_NAME, serverSelectionTimeoutMS: 10_000 });
    await repairIndexes();
    return;
  }

  memoryServer = await MongoMemoryServer.create();
  await mongoose.connect(memoryServer.getUri(), { dbName: TEST_DB_NAME });
  await repairIndexes();
}

/**
 * Brings the test database's indexes in line with the models.
 *
 * The test database PERSISTS between runs, so it can carry indexes the
 * models no longer declare — most importantly the reviews collection's
 * legacy `{ product, customer }` compound index, which makes a customerless
 * global review collide with the next one.
 *
 * Without this, a test would pass or fail depending on what the database
 * looked like the last time someone ran it.
 */
async function repairIndexes(): Promise<void> {
  /* eslint-disable no-console */
  try {
    await Review.collection.dropIndex('product_1_customer_1').catch(() => {
      /* Not there — nothing to drop. */
    });
    await Review.collection.createIndex(
      { dedupeKey: 1 },
      { unique: true, name: 'dedupeKey_1' }
    );
  } catch (err) {
    console.error('[test] index repair failed:', err);
  }
  /* eslint-enable no-console */
}

export async function disconnectTestDb(): Promise<void> {
  await mongoose.disconnect();
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
}

/**
 * Wipes the test database between tests.
 *
 * WHY THIS LISTS THE COLLECTIONS INSTEAD OF USING `mongoose.connection.collections`
 * ---------------------------------------------------------------------------
 * `mongoose.connection.collections` only holds the collections mongoose has
 * ALREADY loaded. A collection that first appears when a test writes to it
 * (the announcements collection, for instance) is not in that map yet, so a
 * wipe built on that map would miss it entirely.
 *
 * Listing the collections straight from the server covers every one of them,
 * loaded or not.
 *
 * WHY IT DELETES DOCUMENTS INSTEAD OF DROPPING THE DATABASE
 * ----------------------------------------------------------
 * `dropDatabase()` takes the indexes with it, and mongoose only syncs the
 * models' declared indexes at CONNECT time (`autoIndex`). Re-syncing them
 * after a drop is racy — the drop can still be in flight on the server when
 * `syncIndexes()` runs, and the index build then fails with
 * "caused by :: dropDatabase command". Deleting the documents keeps every
 * index exactly as it was, so the unique indexes the suite depends on (the
 * users' `email_1`, the reviews' `dedupeKey_1`) survive the wipe.
 *
 * THE LEFTOVER ROW
 * ----------------
 * The wipe runs at the START of a test, never at the END of a file, so
 * whatever the previous test file seeded is still in the database when the
 * next file's `beforeAll` runs. Every test file seeds the same
 * `admin@example.com`, so a file that seeds its admin in `beforeAll` would
 * collide with the previous file's admin row on the unique `email_1` index
 * (E11000) — and only when it did not happen to run first. That is why the
 * seed belongs in `beforeEach`, after the wipe.
 */
export async function clearTestDb(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) return;

  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  if (collections.length === 0) return;

  await Promise.all(
    collections.map((c) => db.collection(c.name).deleteMany({}))
  );
}

// ---------------------------------------------------------------------------
// Master-data fixtures — ids are captured so tests can reference them.
// ---------------------------------------------------------------------------

export interface TaxonomyFixture {
  brands: Record<string, mongoose.Types.ObjectId>;
  notes: Record<string, mongoose.Types.ObjectId>;
  genres: Record<string, mongoose.Types.ObjectId>;
  seasons: Record<string, mongoose.Types.ObjectId>;
  occasions: Record<string, mongoose.Types.ObjectId>;
  weathers: Record<string, mongoose.Types.ObjectId>;
  times: Record<string, mongoose.Types.ObjectId>;
}

/** Minimal field sets the models require (see each *.model.ts). */
const brandRows = ['Dior', 'Chanel', 'Tom Ford', 'Lattafa', 'Zara'];
const noteRows = ['Oud', 'Bergamot', 'Rose', 'Vanilla', 'Sandalwood', 'Amber', 'Cedarwood', 'Vetiver', 'Jasmine', 'Tonka Bean'];
const genreRows = ['Woody', 'Fresh', 'Floral', 'Gourmand'];
const seasonRows = ['Summer', 'Winter', 'Spring', 'Autumn'];
const occasionRows = ['Daily', 'Party', 'Office', 'Date Night'];
const weatherRows = ['Hot', 'Cold', 'Rainy', 'Cloudy'];
const timeRows = ['Day', 'Night', 'Morning', 'Evening'];

/** Brand uses `logo`; every other taxonomy model uses `image`. */
function mediaFields(name: string, isBrand: boolean): Record<string, string> {
  return {
    ...(isBrand
      ? { logo: `https://img.test/${name}.png` }
      : { image: `https://img.test/${name}.png` }),
    imageFileId: `file_${name.replace(/\s+/g, '_')}`,
  };
}

export async function seedTaxonomy(): Promise<TaxonomyFixture> {
  // Every taxonomy model has the same `{name, slug, image fields, isActive}`
  // create-shape, but their TS interfaces differ (Brand has `logo`,
  // `isFeatured`; Genre/Season/etc. have `image`). Typing the param as
  // `typeof Brand` makes the other six fail to typecheck, so we accept any
  // model with a compatible `create` and cast at the boundary — these are
  // test fixtures, and the runtime shapes are uniform.
  const mk = async (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Model: any,
    names: string[],
    isBrand = false
  ): Promise<Record<string, mongoose.Types.ObjectId>> => {
    const out: Record<string, mongoose.Types.ObjectId> = {};
    for (const name of names) {
      const doc = await Model.create({
        name,
        slug: name.toLowerCase().replace(/\s+/g, '-'),
        ...(name === 'Dior' ? { isFeatured: true } : {}),
        ...mediaFields(name, isBrand),
      });
      out[name] = doc._id;
    }
    return out;
  };

  return {
    brands: await mk(Brand, brandRows, true),
    notes: await mk(Note, noteRows),
    genres: await mk(Genre, genreRows),
    seasons: await mk(Season, seasonRows),
    occasions: await mk(Occasion, occasionRows),
    weathers: await mk(Weather, weatherRows),
    times: await mk(Time, timeRows),
  };
}

export interface ProductSpec {
  name: string;
  brand: mongoose.Types.ObjectId;
  genres?: mongoose.Types.ObjectId[];
  top?: mongoose.Types.ObjectId[];
  middle?: mongoose.Types.ObjectId[];
  base?: mongoose.Types.ObjectId[];
  seasons?: mongoose.Types.ObjectId[];
  occasions?: mongoose.Types.ObjectId[];
  weathers?: mongoose.Types.ObjectId[];
  times?: mongoose.Types.ObjectId[];
  /** Variant prices — index 0 is used by price sorting. */
  prices?: number[];
  aliases?: string[];
  description?: string;
  /** The name of the perfume this one duplicates. */
  dupeOf?: string;
  gender?: 'masculine' | 'feminine' | 'unisex';
  isActive?: boolean;
}

export async function seedProducts(
  tax: TaxonomyFixture,
  specs: ProductSpec[]
): Promise<Record<string, mongoose.Types.ObjectId>> {
  const ids: Record<string, mongoose.Types.ObjectId> = {};
  const sizes = ['3ml', '5ml', '10ml', '15ml', '30ml'] as const;
  for (const spec of specs) {
    const prices = spec.prices ?? [1000];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const doc = await (Product as any).create({
      name: spec.name,
      brand: spec.brand,
      genres: spec.genres ?? [],
      notes: { top: spec.top ?? [], middle: spec.middle ?? [], base: spec.base ?? [] },
      seasons: spec.seasons ?? [],
      occasions: spec.occasions ?? [],
      weathers: spec.weathers ?? [],
      times: spec.times ?? [],
      description: spec.description ?? '',
      dupeOf: spec.dupeOf ?? '',
      gender: spec.gender ?? 'unisex',
      aliases: spec.aliases ?? [],
      isActive: spec.isActive ?? true,
      images: [{ url: 'https://img.test/p.png', fileId: 'file_p' }],
      variants: sizes.map((size, i) => ({
        size,
        price: prices[i] ?? prices[prices.length - 1],
        isActive: true,
      })),
    });
    ids[spec.name] = doc._id;
  }
  return ids;
}

/**
 * Seed a purchase batch per product.
 *
 * The stock model is batch-based: a product's stock is the sum of its active
 * batches' `remainingMl`. The buffer and the low-stock threshold live on the
 * PRODUCT (product-level inventory settings), not on the batch — so the
 * fixtures set those on the product too.
 */
export async function seedInventory(
  rows: Array<{
    product: mongoose.Types.ObjectId;
    productName: string;
    remainingMl: number;
    /** Capacity of ONE original bottle. Defaults to 100ml. */
    sourceBottleSizeMl?: number;
    /** How many original bottles in the batch. Defaults to 1. */
    quantity?: number;
    /** Product-level safety buffer. Defaults to 0. */
    safetyBufferMl?: number;
    /** Product-level low-stock threshold. Defaults to 30. */
    lowStockThresholdMl?: number;
  }>
): Promise<void> {
  for (const r of rows) {
    const sourceBottleSizeMl = r.sourceBottleSizeMl ?? 100;
    const quantity = r.quantity ?? 1;
    const totalMl = sourceBottleSizeMl * quantity;

    await InventoryBatch.create({
      product: r.product,
      productName: r.productName,
      sourceBottleSizeMl,
      quantity,
      totalMl,
      remainingMl: Math.min(r.remainingMl, totalMl),
      purchaseCost: 100,
      purchaseDate: new Date(),
      supplier: '',
      notes: '',
      isActive: true,
    });

    await Product.updateOne(
      { _id: r.product },
      {
        $set: {
          safetyBufferMl: r.safetyBufferMl ?? 0,
          lowStockThresholdMl: r.lowStockThresholdMl ?? 30,
        },
      }
    );
  }
}

/** Convenience: run the built filter against Mongo and return matching names. */
export async function runFilter(
  filter: mongoose.FilterQuery<unknown>
): Promise<string[]> {
  const rows = await Product.find(filter).sort({ name: 1 }).lean().exec();
  return rows.map((r) => String((r as { name: string }).name));
}

/* ------------------------------------------------------------------
 *  Atomizer fixtures
 * ------------------------------------------------------------------ */

/**
 * Seed atomizers covering EVERY selling size.
 *
 * Every order line must name a bottle that comes in a size matching the
 * line's decant size, so the fixtures have to cover 3ml/5ml/10ml/15ml/30ml
 * — otherwise every order test would be rejected for "no compatible
 * bottle" rather than for the reason it is actually testing.
 *
 * The sizes are written in the BARE form ("10", not "10ml") on purpose:
 * that is exactly how the live database stores them, and it is what makes
 * the millilitre-normalisation the code relies on worth testing.
 */
export interface AtomizerFixture {
  /** One atomizer with every size, priced per size. */
  universal: mongoose.Types.ObjectId;
  /** A 10ml-only bottle — used to test the incompatibility rejection. */
  tenMlOnly: mongoose.Types.ObjectId;
  /** The per-size add-on price on the universal bottle. */
  additionalPrice: number;
}

export const ATOMIZER_ADDITIONAL_PRICE = 30;

/**
 * The id of the universal bottle seeded by the last `seedAtomizers()` call.
 *
 * `line()` reads it so a test that only cares about the product and the
 * size does not have to repeat the atomizer id at every call site — the
 * bottle is bookkeeping, not the subject of the test.
 */
let universalAtomizerId = '';

export async function seedAtomizers(): Promise<AtomizerFixture> {
  const universal = await Atomizer.create({
    name: 'Test Universal Atomizer',
    slug: 'test-universal-atomizer',
    image: 'https://img.test/atomizer-universal.png',
    imageFileId: 'file_atomizer_universal',
    sizes: [
      { size: '3', additionalPrice: ATOMIZER_ADDITIONAL_PRICE },
      { size: '5', additionalPrice: ATOMIZER_ADDITIONAL_PRICE },
      { size: '10', additionalPrice: ATOMIZER_ADDITIONAL_PRICE },
      { size: '15', additionalPrice: ATOMIZER_ADDITIONAL_PRICE },
      { size: '30', additionalPrice: ATOMIZER_ADDITIONAL_PRICE },
    ],
    isActive: true,
  });

  const tenMlOnly = await Atomizer.create({
    name: 'Test 10ml Atomizer',
    slug: 'test-10ml-atomizer',
    image: 'https://img.test/atomizer-10ml.png',
    imageFileId: 'file_atomizer_10ml',
    sizes: [{ size: '10', additionalPrice: ATOMIZER_ADDITIONAL_PRICE }],
    isActive: true,
  });

  universalAtomizerId = String(universal._id);

  return {
    universal: universal._id,
    tenMlOnly: tenMlOnly._id,
    additionalPrice: ATOMIZER_ADDITIONAL_PRICE,
  };
}

/**
 * Build an order line that names a compatible bottle.
 *
 * Every order line must carry an atomizer, so a test that only cares about
 * the PRODUCT and SIZE still has to supply one. This keeps that boilerplate
 * in one place: `line(productId, '30ml')` rather than repeating the
 * atomizer id at every call site.
 *
 * Pass an explicit `atomizer` to test a SPECIFIC bottle — including a
 * deliberately incompatible one.
 */
export function line(
  product: string,
  size: '3ml' | '5ml' | '10ml' | '15ml' | '30ml',
  quantity = 1,
  atomizer?: string
): {
  product: string;
  size: '3ml' | '5ml' | '10ml' | '15ml' | '30ml';
  quantity: number;
  atomizer?: string;
} {
  const bottle = atomizer ?? universalAtomizerId;
  return {
    product,
    size,
    quantity,
    ...(bottle ? { atomizer: bottle } : {}),
  };
}

/**
 * Extracts the visible text from a PDF buffer.
 *
 * WHY THIS EXISTS
 * ---------------
 * pdfkit writes its page content into a COMPRESSED (`FlateDecode`)
 * stream, so a `buffer.toString()` search for a string drawn on the page
 * finds nothing — the bytes are deflated. A test that asserts "the
 * invoice shows the bottle's name" has to look at the DECODED content
 * stream to see it.
 *
 * HOW THE TEXT IS ENCODED
 * -----------------------
 * The invoice uses the base-14 PDF fonts (Helvetica / Helvetica-Bold)
 * with `/WinAnsiEncoding` and NO embedded font program, so the bytes in
 * the content stream are plain WinAnsi character codes. pdfkit writes
 * them as hex strings inside a `TJ` array, one chunk per text run, with
 * kerning numbers between the chunks:
 *
 *     [<466972> 15 <737420536e696666> 10 <6572> 0] TJ
 *
 * The numbers in the array are kerning adjustments in thousandths of an
 * em — they are NOT text and are skipped. The hex chunks are decoded as
 * WinAnsi and concatenated.
 *
 * It is a test helper, not a general PDF parser — it only needs to be
 * right enough to see the strings this project writes.
 */
export function extractPdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const chunks: string[] = [];

  const streamPattern = /stream\r?\n?([\s\S]*?)\r?\n?endstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamPattern.exec(raw)) !== null) {
    const body = Buffer.from(match[1], 'latin1');
    let decoded: string;
    try {
      decoded = zlib.inflateSync(body).toString('latin1');
    } catch {
      /* Not a deflate stream (e.g. an embedded font). Try it raw. */
      decoded = body.toString('latin1');
    }
    chunks.push(decoded);
  }

  const content = chunks.join('\n');
  const pieces: string[] = [];

  /* `[<hex> num <hex> ...] TJ` — a show-text array. */
  const arrayPattern = /\[([^\]]*)\]\s*TJ/g;
  let array: RegExpExecArray | null;
  while ((array = arrayPattern.exec(content)) !== null) {
    const hexPattern = /<([0-9a-fA-F\s]*)>/g;
    let hex: RegExpExecArray | null;
    while ((hex = hexPattern.exec(array[1])) !== null) {
      pieces.push(decodeWinAnsiHex(hex[1]));
    }
    pieces.push('\n');
  }

  /* `(literal) Tj` — a show-text string. */
  const literalPattern = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let literal: RegExpExecArray | null;
  while ((literal = literalPattern.exec(content)) !== null) {
    pieces.push(
      literal[1].replace(/\\([()\\])/g, '$1').replace(/\\(\d{1,3})/g, (_m, oct) =>
        String.fromCharCode(parseInt(oct, 8))
      )
    );
    pieces.push('\n');
  }

  return pieces.join('');
}

/** Decodes an even-length hex string of WinAnsi character codes. */
function decodeWinAnsiHex(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0) return '';
  let out = '';
  for (let i = 0; i < clean.length; i += 2) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}
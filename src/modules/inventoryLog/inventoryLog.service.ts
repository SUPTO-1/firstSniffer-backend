import type { ClientSession } from 'mongoose';
import { InventoryLog } from './inventoryLog.model';
import {
  buildMongooseQuery,
  type PagedResult,
} from '../../utils/queryBuilder';
import type {
  IInventoryLog,
  InventoryLogDoc,
  InventoryLogType,
  PublicInventoryLog,
  PublicInventoryLogUserRef,
} from './inventoryLog.interface';
import { INVENTORY_LOG_QUERY_CONFIG } from './inventoryLog.interface';

export interface WriteLogInput {
  inventory: string;
  product: string;
  type: InventoryLogType;
  quantityMl: number;
  note?: string;
  referenceId?: string;
  createdBy?: string;
}

function pickPopulatedProduct(v: unknown): { id: string; name: string; slug: string } | null {
  if (!v || typeof v !== 'object') return null;
  const raw = v as Record<string, unknown>;
  return {
    id: pickRowId(raw),
    name: String(raw.name ?? ''),
    slug: String(raw.slug ?? ''),
  };
}

function pickPopulatedUser(v: unknown): PublicInventoryLogUserRef | null {
  if (!v || typeof v !== 'object') return null;
  const raw = v as Record<string, unknown>;
  return {
    id: pickRowId(raw),
    name: String(raw.name ?? ''),
    email: String(raw.email ?? ''),
  };
}

/**
 * Read the row's own identifier.
 *
 * The list view runs `.lean()` through `executePagedQuery`, which already
 * normalises `_id` into `id` and then DELETES `_id` from the returned row.
 * So a lean row has `id` but no `_id`, while a full Mongoose document has
 * `_id` but no `id`.
 *
 * Reading only `_id` therefore produced an EMPTY id for every listed row —
 * which the admin table then used as the React key, producing one
 * "duplicate key" warning per row and breaking row identity on re-render.
 */
function pickRowId(raw: Record<string, unknown>): string {
  const id = raw.id ?? raw._id;
  return id ? String(id) : '';
}

export function toPublicInventoryLog(doc: unknown): PublicInventoryLog {
  const raw = doc as Record<string, unknown> & {
    _id?: unknown;
    createdAt?: Date;
    updatedAt?: Date;
  };
  return {
    id: pickRowId(raw),
    inventory: raw.inventory ? String(raw.inventory) : '',
    product: pickPopulatedProduct(raw.product),
    type: (raw.type as InventoryLogType) ?? 'add',
    quantityMl: Number(raw.quantityMl ?? 0),
    referenceId:
      typeof raw.referenceId === 'string' && raw.referenceId.length > 0
        ? raw.referenceId
        : null,
    note: String(raw.note ?? ''),
    createdBy: pickPopulatedUser(raw.createdBy),
    createdAt: raw.createdAt?.toISOString?.(),
    updatedAt: raw.updatedAt?.toISOString?.(),
  };
}

/**
 * Internal helper used by the inventory service to write one log row per
 * mutation. Accepts an optional Mongoose session so a future change to use
 * Mongo transactions is a one-line addition.
 */
export async function writeLog(
  input: WriteLogInput,
  session?: ClientSession
): Promise<void> {
  const payload: Partial<IInventoryLog> = {
    inventory: input.inventory as unknown as IInventoryLog['inventory'],
    product: input.product as unknown as IInventoryLog['product'],
    type: input.type,
    quantityMl: input.quantityMl,
    referenceId: input.referenceId ?? undefined,
    note: input.note ?? '',
  };
  if (input.createdBy) {
    payload.createdBy = input.createdBy as unknown as IInventoryLog['createdBy'];
  }
  await InventoryLog.create([payload], { session });
}

export function listInventoryLogs(
  queryStr: Record<string, unknown>
): Promise<PagedResult<PublicInventoryLog>> {
  // List view runs `.lean()`. We map each row through toPublicInventoryLog
  // so createdBy / product are normalized from populated objects to the
  // public shape.
  //
  // WHY THIS DOES NOT USE `executePagedQuery`
  //
  // The admin table shows a Product name and a "By" (staff) name on every
  // row, so the two refs MUST be populated before the rows are mapped.
  // `executePagedQuery` has no populate hook, and without one the adapter
  // receives a bare ObjectId — which it cannot read a name from, so both
  // columns rendered EMPTY. This mirrors `listInventoryBatches`, which
  // likewise runs its own query in order to populate `product`.
  const { filter, sort, skip, limit, page } = buildMongooseQuery<InventoryLogDoc>(
    queryStr,
    INVENTORY_LOG_QUERY_CONFIG
  );

  return Promise.all([
    InventoryLog.find(filter)
      .populate('product', 'name slug')
      .populate('createdBy', 'name email')
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean<InventoryLogDoc[]>()
      .exec(),
    InventoryLog.countDocuments(filter).exec(),
  ]).then(([raw, total]) => {
    const results = raw.map((row) => {
      const doc = row as unknown as Record<string, unknown>;
      if (doc._id && doc.id === undefined) doc.id = String(doc._id);
      delete doc._id;
      delete doc.__v;
      return toPublicInventoryLog(doc);
    });

    return {
      results,
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    };
  });
}

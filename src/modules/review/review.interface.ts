import type { Document, Types } from 'mongoose';
import type { QueryConfig } from '../../utils/queryBuilder';

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

/**
 * Which kind of review this is.
 *
 *   - 'product' — reviews a specific product the customer bought, scoped
 *     to one order item (`order` + `product` + `size`).
 *   - 'global'  — reviews the shop as a whole, from a buyer who ordered
 *     over Facebook/WhatsApp. No product, no order, may carry photos.
 */
export type ReviewKind = 'product' | 'global';

export interface IReview {
  kind: ReviewKind;
  /** NULLABLE — a global review has no product. */
  product?: Types.ObjectId;
  /** The order a product review was written against. */
  order?: Types.ObjectId;
  /** The bottle size a product review is about. */
  size?: '3ml' | '5ml' | '10ml' | '15ml' | '30ml';
  customer: Types.ObjectId;
  rating: number;
  title: string;
  comment: string;
  images: { url: string; fileId: string }[];
  status: ReviewStatus;
  isActive: boolean;
  /**
   * The server-computed uniqueness key. See `review.model.ts` for the
   * exact shape. Never accepted from a client.
   */
  dedupeKey?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type ReviewDoc = IReview & Document & { _id: unknown };

export interface PublicReview {
  id: string;
  kind: ReviewKind;
  /** NULLABLE — a global review has no product. */
  product: { id: string; name: string; slug: string } | null;
  /** The order a product review was written against. */
  order?: { id: string; orderNumber: string } | null;
  /** The size a product review is about. */
  size?: string | null;
  customer: { id: string; name: string };
  rating: number;
  title: string;
  comment: string;
  images: { url: string; fileId: string }[];
  status: ReviewStatus;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export const REVIEW_QUERY_CONFIG: QueryConfig = {
  searchFields: ['title', 'comment'],
  allowedFilters: {
    kind: 'enum:product,global',
    status: 'enum:pending,approved,rejected',
    rating: 'number',
    product: 'objectId',
    customer: 'objectId',
    isActive: 'boolean',
  },
  defaultSort: '-createdAt',
  maxLimit: 100,
};

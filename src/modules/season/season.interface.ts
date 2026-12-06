import type { Document } from 'mongoose';
import type { QueryConfig } from '../../utils/queryBuilder';

export interface ISeason {
  name: string;
  slug: string;
  image: string;
  imageFileId: string;
  isActive: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}
export type SeasonDoc = ISeason & Document & { _id: unknown };
export interface PublicSeason {
  id: string;
  name: string;
  slug: string;
  image: string;
  imageFileId: string;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}
export const SEASON_QUERY_CONFIG: QueryConfig = {
  searchFields: ['name', 'slug'],
  allowedFilters: { isActive: 'boolean' },
  defaultSort: '-createdAt',
  maxLimit: 1000,
};

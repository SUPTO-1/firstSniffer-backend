import { Router } from 'express';
import { listPublicVibeFacets } from './public.vibe.controller';

const router = Router();

// No auth — public storefront.
router.get('/vibe-facets', listPublicVibeFacets);

export default router;

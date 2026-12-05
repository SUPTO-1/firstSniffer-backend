import type { Request, Response } from 'express';
import * as service from './shippingOption.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

export const listShippingOptionsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const data = await service.listShippingOptions();
    return sendResponse(res, { message: 'Shipping options fetched', data });
  }
);

export const createShippingOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.createShippingOption(req.body);
    return sendResponse(res, {
      statusCode: 201,
      message: 'Shipping option created',
      data,
    });
  }
);

export const updateShippingOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.updateShippingOption(req.params.id, req.body);
    return sendResponse(res, { message: 'Shipping option updated', data });
  }
);

export const deleteShippingOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await service.deleteShippingOption(req.params.id);
    return sendResponse(res, { message: 'Shipping option deleted', data: null });
  }
);

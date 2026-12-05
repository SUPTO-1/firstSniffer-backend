import type { Request, Response } from 'express';
import * as service from './advanceOption.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

export const listAdvanceOptionsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const data = await service.listAdvanceOptions();
    return sendResponse(res, { message: 'Advance options fetched', data });
  }
);

export const createAdvanceOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.createAdvanceOption(req.body);
    return sendResponse(res, {
      statusCode: 201,
      message: 'Advance option created',
      data,
    });
  }
);

export const updateAdvanceOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.updateAdvanceOption(req.params.id, req.body);
    return sendResponse(res, { message: 'Advance option updated', data });
  }
);

export const deleteAdvanceOptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await service.deleteAdvanceOption(req.params.id);
    return sendResponse(res, { message: 'Advance option deleted', data: null });
  }
);

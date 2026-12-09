import type { Request, Response } from 'express';
import * as service from './announcement.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

export const listAnnouncementsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const data = await service.listAnnouncements();
    return sendResponse(res, { message: 'Announcements fetched', data });
  }
);

export const createAnnouncementHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.createAnnouncement(req.body);
    return sendResponse(res, {
      statusCode: 201,
      message: 'Announcement created',
      data,
    });
  }
);

export const updateAnnouncementHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.updateAnnouncement(req.params.id, req.body);
    return sendResponse(res, { message: 'Announcement updated', data });
  }
);

export const deleteAnnouncementHandler = asyncHandler(
  async (req: Request, res: Response) => {
    await service.deleteAnnouncement(req.params.id);
    return sendResponse(res, {
      message: 'Announcement deleted',
      data: null,
    });
  }
);

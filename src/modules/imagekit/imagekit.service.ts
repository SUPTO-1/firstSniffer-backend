import ImageKit from 'imagekit';
import { imagekitConfig } from '../../config/imagekit';

// Singleton ImageKit SDK instance shared by the auth endpoint and the
// file-delete helper. Created once at module load.
export const ik = new ImageKit({
  publicKey: imagekitConfig.publicKey,
  privateKey: imagekitConfig.privateKey,
  urlEndpoint: imagekitConfig.urlEndpoint,
});

export interface ImageKitAuthTriplet {
  token: string;
  expire: number;
  signature: string;
  publicKey: string;
}

/**
 * Mint a fresh auth triplet on every call.
 *
 * Why no cache: ImageKit treats the `token` field as a single-use upload
 * credential. Reusing the same token for two uploads within the TTL window
 * is rejected as a replay attempt, surfacing as a confusing
 * "Image is required" / "token has been used before" failure on the second
 * image. The signing cost is one HMAC over a small payload — trivial
 * relative to the upload itself — so we always pay it.
 *
 * (Earlier we cached the triplet for 25min; that was the bug.)
 */
export function getImageKitAuth(): ImageKitAuthTriplet {
  const params = ik.getAuthenticationParameters();
  return {
    token: params.token,
    expire: params.expire,
    signature: params.signature,
    publicKey: imagekitConfig.publicKey,
  };
}

/** Best-effort file deletion — never throws so callers can fire-and-forget. */
export async function deleteImageKitFile(fileId: string): Promise<void> {
  try {
    await ik.deleteFile(fileId);
  } catch {
    // intentional: storage cleanup must not fail user-facing operations
  }
}

/**
 * The ImageKit folder admin-authored review photos are stored in.
 *
 * The admin upload endpoint (`GET /api/imagekit/auth`) lets the CLIENT
 * name the folder, so this is only the default the admin review form
 * starts from, not a hard constraint.
 */
export const REVIEW_UPLOAD_FOLDER = 'reviews';

/** The largest decoded image the review uploader accepts (bytes). */
export const REVIEW_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Uploads a review photo to ImageKit, SERVER-SIDE.
 *
 * The admin flow mints a signed triplet and uploads straight from the
 * browser, which is more efficient. This server-side path exists for
 * the case where the bytes arrive as a data URL instead, and the folder
 * is fixed here rather than chosen by the caller.
 *
 * @param dataUrl A `data:image/...;base64,...` URL.
 * @returns The stored image's `url` and `fileId`.
 */
export async function uploadReviewImage(dataUrl: string): Promise<{
  url: string;
  fileId: string;
}> {
  const match = /^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i.exec(
    dataUrl.trim()
  );
  if (!match) {
    throw new Error('Image must be a PNG, JPEG, WEBP or GIF data URL');
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) {
    throw new Error('Image is empty');
  }
  if (buffer.length > REVIEW_UPLOAD_MAX_BYTES) {
    throw new Error('Image is too large');
  }

  const extension =
    match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const res = await ik.upload({
    file: buffer,
    fileName: `review-${Date.now()}.${extension}`,
    folder: REVIEW_UPLOAD_FOLDER,
    useUniqueFileName: true,
  });

  if (!res.url || !res.fileId) {
    throw new Error('Image upload failed');
  }
  return { url: res.url, fileId: res.fileId };
}

/**
 * Lists (and optionally deletes) the review photos sitting on ImageKit.
 *
 * The review photo uploader writes real files to the ImageKit account.
 * During end-to-end testing a 1x1 PNG was uploaded, and it stays there
 * unless it is explicitly deleted — the review row is removed from
 * MongoDB, but the CDN file is not.
 *
 * Usage:
 *   npx ts-node src/seed/cleanupCustomerUploads.cli.ts            # list only
 *   npx ts-node src/seed/cleanupCustomerUploads.cli.ts --delete   # delete all
 */
import { ik, REVIEW_UPLOAD_FOLDER } from '../modules/imagekit/imagekit.service';

async function main() {
  const shouldDelete = process.argv.includes('--delete');

  const res = await ik.listFiles({
    path: `/${REVIEW_UPLOAD_FOLDER}`,
    limit: 100,
  });

  const files =
    (res as unknown as { fileId?: string; name?: string; url?: string }[]) ??
    [];
  console.log(`files in /${REVIEW_UPLOAD_FOLDER}: ${files.length}`);
  for (const f of files) {
    console.log('  ', f.fileId, '|', f.name, '|', f.url);
  }

  if (!shouldDelete) {
    console.log('\n(re-run with --delete to remove them)');
    return;
  }

  for (const f of files) {
    if (!f.fileId) continue;
    try {
      await ik.deleteFile(f.fileId);
      console.log('   deleted', f.fileId);
    } catch (e) {
      console.error('   FAILED to delete', f.fileId, (e as Error).message);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });

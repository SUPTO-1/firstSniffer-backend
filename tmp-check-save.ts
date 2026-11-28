import mongoose from 'mongoose';
import fs from 'fs';

for (const line of fs.readFileSync('.env', 'utf-8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (!m) continue;
  let v = m[2].trim();
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    v = v.slice(1, -1);
  }
  process.env[m[1]] = v;
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: 'firstsniffer' });

  const { listProductStock, updateInventorySettings, getInventorySettings } =
    await import('./src/modules/inventory/inventoryStock.service');

  const page = await listProductStock({ page: 1, limit: 30 } as Record<
    string,
    unknown
  >);
  const row = page.results.find((r) =>
    r.productName.toLowerCase().includes('atlantis')
  );
  const id = row!.product!.id;

  console.log('BEFORE listProductStock:');
  console.log(
    JSON.stringify({
      remainingMl: row!.remainingMl,
      safetyBufferMl: row!.safetyBufferMl,
      sellableMl: row!.sellableMl,
    })
  );

  /* Simulate the admin changing the buffer 10 -> 5 and saving. */
  const saved = await updateInventorySettings(id, {
    safetyBufferMl: 5,
    lowStockThresholdMl: 30,
  });
  console.log('\nAFTER updateInventorySettings (the PATCH response):');
  console.log(
    JSON.stringify({
      remainingMl: saved.remainingMl,
      safetyBufferMl: saved.safetyBufferMl,
      sellableMl: saved.sellableMl,
    })
  );

  /* Now the LIST endpoint the admin table calls on refetch. */
  const page2 = await listProductStock({ page: 1, limit: 30 } as Record<
    string,
    unknown
  >);
  const row2 = page2.results.find((r) =>
    r.productName.toLowerCase().includes('atlantis')
  );
  console.log('\nAFTER listProductStock (what refetch() gets):');
  console.log(
    JSON.stringify({
      remainingMl: row2!.remainingMl,
      safetyBufferMl: row2!.safetyBufferMl,
      sellableMl: row2!.sellableMl,
    })
  );

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

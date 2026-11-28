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

const BASE = 'http://localhost:5000/api';

interface StockRow {
  productName: string;
  remainingMl: number;
  safetyBufferMl: number;
  sellableMl: number;
}
interface Envelope<T> {
  data: T;
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: 'firstsniffer' });

  const { signToken } = await import('./src/utils/jwt');
  const { Product } = await import('./src/modules/product/product.model');

  const product = await Product.findOne({
    name: { $regex: 'Atlantis', $options: 'i' },
  }).lean();
  if (!product) throw new Error('product not found');

  const token = signToken({
    sub: '000000000000000000000000',
    email: 'admin@example.com',
    role: 'admin',
  });

  const auth = { Authorization: `Bearer ${token}` };

  const getJson = async <T,>(url: string, init?: RequestInit): Promise<T> =>
    (await fetch(url, init).then((r) => r.json())) as T;

  /* --- 1. the list the admin table loads --- */
  const list1 = await getJson<Envelope<{ results: StockRow[] }>>(
    `${BASE}/inventory/stock?page=1&limit=30`,
    { headers: auth }
  );
  const row1 = list1.data.results.find((r) =>
    r.productName.toLowerCase().includes('atlantis')
  )!;
  console.log(
    'LIST before save:',
    JSON.stringify({
      remainingMl: row1.remainingMl,
      safetyBufferMl: row1.safetyBufferMl,
      sellableMl: row1.sellableMl,
    })
  );

  /* --- 2. the PATCH the Save button fires --- */
  const patch = await getJson<Envelope<StockRow>>(
    `${BASE}/inventory/settings/${product._id}`,
    {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        safetyBufferMl: 10,
        lowStockThresholdMl: 30,
      }),
    }
  );
  console.log(
    'PATCH response:',
    JSON.stringify({
      remainingMl: patch.data?.remainingMl,
      safetyBufferMl: patch.data?.safetyBufferMl,
      sellableMl: patch.data?.sellableMl,
    })
  );

  /* --- 3. the refetch the table does right after saving --- */
  const list2 = await getJson<Envelope<{ results: StockRow[] }>>(
    `${BASE}/inventory/stock?page=1&limit=30`,
    { headers: auth }
  );
  const row2 = list2.data.results.find((r) =>
    r.productName.toLowerCase().includes('atlantis')
  )!;
  console.log(
    'LIST after save (the refetch):',
    JSON.stringify({
      remainingMl: row2.remainingMl,
      safetyBufferMl: row2.safetyBufferMl,
      sellableMl: row2.sellableMl,
    })
  );

  /* --- 4. what the modal reads on reopen --- */
  const settings = await getJson<Envelope<StockRow>>(
    `${BASE}/inventory/settings/${product._id}`,
    { headers: auth }
  );
  console.log(
    'GET settings (modal reopen):',
    JSON.stringify({
      remainingMl: settings.data?.remainingMl,
      safetyBufferMl: settings.data?.safetyBufferMl,
      sellableMl: settings.data?.sellableMl,
    })
  );

  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

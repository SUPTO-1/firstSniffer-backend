/**
 * Boots an in-memory MongoDB on a fixed port so the dev servers have a
 * database. This machine has no MongoDB binaries and no Docker daemon.
 */
import { MongoMemoryServer } from 'mongodb-memory-server';

(async () => {
  const mongod = await MongoMemoryServer.create({
    instance: { port: 64598, dbName: 'firstsniffer' },
  });
  console.log('MONGO_URI=' + mongod.getUri());
  process.stdout.write('READY\n');
  const stop = async () => {
    await mongod.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})();

import mongoose from 'mongoose';
import { env } from './env';

/**
 * Singleton MongoDB connection.
 * Reconnects automatically (handled by Mongoose) and exits the process on
 * unrecoverable initial connection failure so the orchestrator can restart.
 */
let connecting: Promise<typeof mongoose> | null = null;

export async function connectDatabase(): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1) {
    return mongoose;
  }
  if (connecting) return connecting;

  mongoose.set('strictQuery', true);

  mongoose.connection.on('connected', () => {
    // eslint-disable-next-line no-console
    console.log('[mongo] connected');
  });
  mongoose.connection.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error('[mongo] connection error:', err.message);
  });
  mongoose.connection.on('disconnected', () => {
    // eslint-disable-next-line no-console
    console.warn('[mongo] disconnected');
  });
  mongoose.connection.on('reconnected', () => {
    // eslint-disable-next-line no-console
    console.log('[mongo] reconnected');
  });

  connecting = mongoose
    .connect(env.mongoUri, {
      serverSelectionTimeoutMS: 10_000,
      /**
       * THE CONNECTION POOL IS THE BACKEND'S REAL CONCURRENCY LIMIT.
       *
       * Every request that touches the database holds a pooled
       * connection for the length of its query. So the number of
       * requests that can be in flight at once is capped here — the
       * rest queue, and the queue is what the customer feels as
       * latency.
       *
       * At 10 connections, a load test with 100 concurrent users had
       * ten times as many requests queueing as could be served, and the
       * queue was long enough for the client to start dropping
       * connections (ECONNRESET / ECONNREFUSED) rather than merely
       * waiting.
       *
       * 50 comfortably covers the storefront's real traffic on a single
       * instance: each request holds a connection for a few
       * milliseconds, so 50 connections can serve several hundred
       * requests per second. The cost is a handful of extra sockets on
       * the Mongo server, which is not a constraint for a store of this
       * size.
       */
      maxPoolSize: 50,
      /**
       * The default `minPoolSize` is 0, which means the pool starts
       * EMPTY and opens connections as demand arrives — so the first
       * burst of traffic after a quiet period pays the TCP + handshake
       * cost for every connection at once. Keeping a few warm removes
       * that spike.
       */
      minPoolSize: 5,
      /**
       * A request that cannot get a connection in this long gets a
       * clear error instead of hanging until the client gives up.
       */
      waitQueueTimeoutMS: 10_000,
      autoIndex: env.nodeEnv !== 'production',
    })
    .then((m) => m)
    .catch((err) => {
      connecting = null;
      // eslint-disable-next-line no-console
      console.error('[mongo] initial connection failed:', err.message);
      throw err;
    });

  return connecting;
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

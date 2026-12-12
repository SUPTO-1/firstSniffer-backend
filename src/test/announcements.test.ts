import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { User } from '../modules/user/user.model';
import { Announcement } from '../modules/announcement/announcement.model';
import { connectTestDb, disconnectTestDb, clearTestDb } from './harness';

/**
 * The site-wide announcements.
 *
 * THE FEATURE: the store used to have exactly ONE announcement, stored
 * as five flat fields on the Settings singleton and shown to the
 * customer in a MODAL. The admin now manages a LIST of announcements in
 * its own collection, switches each one on and off, and the storefront
 * shows the active ones as a bar.
 *
 * THE FOUR THINGS THIS SUITE PINS
 *
 *   1. THE ADMIN LIST SHOWS EVERYTHING. The admin endpoint returns
 *      active AND inactive announcements — a draft has to be visible to
 *      the admin who wrote it.
 *
 *   2. THE PUBLIC LIST SHOWS ONLY THE ACTIVE ONES. A draft must never
 *      leak to a customer, and the public endpoint is unauthenticated,
 *      so "inactive" has to be filtered on the SERVER rather than in the
 *      storefront.
 *
 *   3. THE ADMIN ENDPOINTS ARE ADMIN-ONLY. An unauthenticated or
 *      non-admin request must not be able to create, edit, deactivate
 *      or delete an announcement.
 *
 *   4. THE ANNOUNCEMENT IS THE TITLE AND NOTHING ELSE. There is no
 *      body, no description and no link — the bar shows one line of
 *      text. The schemas are `.strict()`, so a request carrying the old
 *      fields is REJECTED rather than silently ignored. A stale client
 *      must fail loudly, not quietly write something with no effect.
 */

let app: ReturnType<typeof createApp>;
let adminToken: string;

beforeAll(async () => {
  await connectTestDb();
  app = createApp();
});

afterAll(async () => {
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();

  /**
   * The admin is seeded HERE, not in `beforeAll`, and that matters.
   *
   * `clearTestDb()` truncates the collections at the START of each test,
   * but never at the end of a file — so whatever the PREVIOUS test file
   * left behind is still in the database when this file's `beforeAll`
   * runs. Seeding `admin@example.com` there collided with the previous
   * file's admin row (E11000 on the unique `email_1` index) whenever
   * this file did not run first.
   *
   * Seeding inside `beforeEach` puts the insert AFTER the truncation, so
   * the collection is guaranteed empty at that moment. The token is
   * re-minted with the new admin's id for the same reason.
   */
  const admin = await User.create({
    name: 'Test Admin',
    email: 'admin@example.com',
    phone: '01800000000',
    password: 'hashed-placeholder',
    role: 'admin',
    isGuest: false,
    isActive: true,
    addresses: [],
  });

  const { signToken } = await import('../utils/jwt');
  adminToken = signToken({
    sub: String(admin._id),
    email: admin.email ?? undefined,
    role: 'admin',
  });
});

/* ==================================================================
 *  The admin list
 * ================================================================== */

describe('the admin announcement list', () => {
  it('returns every announcement, active and inactive', async () => {
    await Announcement.create({
      title: 'Free delivery this week',
      isActive: true,
      displayOrder: 0,
    });
    await Announcement.create({
      title: 'A draft nobody should see',
      isActive: false,
      displayOrder: 1,
    });

    const res = await request(app)
      .get('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(
      res.body.data.map((a: { title: string }) => a.title).sort()
    ).toEqual(['A draft nobody should see', 'Free delivery this week']);
  });

  it('orders by display order, then by creation time', async () => {
    await Announcement.create({
      title: 'Third',
      isActive: true,
      displayOrder: 2,
    });
    await Announcement.create({
      title: 'First',
      isActive: true,
      displayOrder: 0,
    });
    await Announcement.create({
      title: 'Second',
      isActive: true,
      displayOrder: 1,
    });

    const res = await request(app)
      .get('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(
      res.body.data.map((a: { title: string }) => a.title)
    ).toEqual(['First', 'Second', 'Third']);
  });

  it('creates an announcement', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Eid collection is live',
        isActive: true,
        displayOrder: 0,
        speed: 'medium',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.title).toBe('Eid collection is live');
    expect(res.body.data.speed).toBe('medium');
    expect(res.body.data.isActive).toBe(true);
  });

  it('trims the title', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: '   Padded title   ' });

    expect(res.status).toBe(201);
    expect(res.body.data.title).toBe('Padded title');
  });

  it('updates an announcement', async () => {
    const doc = await Announcement.create({
      title: 'Before',
      isActive: true,
    });

    const res = await request(app)
      .put(`/api/announcements/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'After' });

    expect(res.status).toBe(200);
    expect(res.body.data.title).toBe('After');
  });

  it('deactivates an announcement', async () => {
    const doc = await Announcement.create({
      title: 'Going quiet',
      isActive: true,
    });

    const res = await request(app)
      .put(`/api/announcements/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false });

    expect(res.status).toBe(200);
    expect(res.body.data.isActive).toBe(false);
  });

  it('deletes an announcement', async () => {
    const doc = await Announcement.create({ title: 'Gone' });

    const res = await request(app)
      .delete(`/api/announcements/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(await Announcement.countDocuments()).toBe(0);
  });

  it('404s on an unknown id', async () => {
    const res = await request(app)
      .put('/api/announcements/64b7f1c2a1b2c3d4e5f60718')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Nope' });

    expect(res.status).toBe(404);
  });
});

/* ==================================================================
 *  The validation
 * ================================================================== */

describe('the announcement validation', () => {
  it('rejects an empty title', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: '' });

    expect(res.status).toBe(400);
  });

  it('rejects a title that is only whitespace', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: '     ' });

    expect(res.status).toBe(400);
  });

  it('rejects a title longer than 160 characters', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'x'.repeat(161) });

    expect(res.status).toBe(400);
  });

  it('accepts a title of exactly 160 characters', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'x'.repeat(160) });

    expect(res.status).toBe(201);
  });

  it('rejects an unknown speed', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Speed test', speed: 'ludicrous' });

    expect(res.status).toBe(400);
  });

  it('rejects a body or a link — the title is the whole announcement', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'One line only',
        body: 'A paragraph the bar cannot show',
        link: '/shop',
      });

    expect(res.status).toBe(400);
    expect(await Announcement.countDocuments()).toBe(0);
  });

  it('rejects the old settings-shaped announcement fields', async () => {
    /* The announcement used to live on the Settings singleton as
     * `announcementEnabled` / `announcementTitle` / … . A stale client
     * sending those must fail loudly, not quietly write something with
     * no effect. */
    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Stale client', announcementEnabled: true });

    expect(res.status).toBe(400);
  });
});

/* ==================================================================
 *  The public list — what the storefront actually sees
 * ================================================================== */

describe('the public announcement list', () => {
  it('returns only the active announcements', async () => {
    await Announcement.create({
      title: 'Live one',
      isActive: true,
      displayOrder: 0,
    });
    await Announcement.create({
      title: 'Draft one',
      isActive: false,
      displayOrder: 1,
    });

    const res = await request(app).get('/api/public/announcements');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].title).toBe('Live one');
  });

  it('needs no authentication', async () => {
    const res = await request(app).get('/api/public/announcements');
    expect(res.status).toBe(200);
  });

  it('never leaks the admin-only isActive flag', async () => {
    await Announcement.create({ title: 'Live one', isActive: true });

    const res = await request(app).get('/api/public/announcements');

    expect(res.status).toBe(200);
    expect(res.body.data[0]).not.toHaveProperty('isActive');
  });

  it('carries the speed so the storefront can pick the pace', async () => {
    await Announcement.create({
      title: 'Quick one',
      isActive: true,
      speed: 'medium',
    });

    const res = await request(app).get('/api/public/announcements');

    expect(res.status).toBe(200);
    expect(res.body.data[0].speed).toBe('medium');
  });

  it('returns an empty list when nothing is active', async () => {
    const res = await request(app).get('/api/public/announcements');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

/* ==================================================================
 *  The admin endpoints are admin-only
 * ================================================================== */

describe('the announcement admin endpoints are guarded', () => {
  it('refuses an unauthenticated read', async () => {
    const res = await request(app).get('/api/announcements');
    expect(res.status).toBe(401);
  });

  it('refuses an unauthenticated create', async () => {
    const res = await request(app)
      .post('/api/announcements')
      .send({ title: 'Sneaky' });

    expect(res.status).toBe(401);
    expect(await Announcement.countDocuments()).toBe(0);
  });

  it('refuses an unauthenticated delete', async () => {
    const doc = await Announcement.create({ title: 'Survivor' });

    const res = await request(app).delete(`/api/announcements/${doc._id}`);

    expect(res.status).toBe(401);
    expect(await Announcement.countDocuments()).toBe(1);
  });

  it('refuses a non-admin', async () => {
    const customer = await User.create({
      name: 'Customer',
      email: 'customer@example.com',
      phone: '01700000000',
      password: 'hashed-placeholder',
      role: 'customer',
      isGuest: false,
      isActive: true,
      addresses: [],
    });

    const { signToken } = await import('../utils/jwt');
    const customerToken = signToken({
      sub: String(customer._id),
      email: customer.email ?? undefined,
      role: 'customer',
    });

    const res = await request(app)
      .post('/api/announcements')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ title: 'Not allowed' });

    expect(res.status).toBe(403);
    expect(await Announcement.countDocuments()).toBe(0);
  });
});

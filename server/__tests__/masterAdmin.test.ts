/**
 * The master admin account (User.isMasterAdmin).
 *
 * - Only the master sees the admin accounts and changes their level, active
 *   state or password. Before this, any super_admin - and any admin with no
 *   level set, which roleGuard treats as super_admin - could change levels,
 *   including their own.
 * - Deactivating or resetting a password ends that admin's open sessions.
 * - No one can block, delete or re-level the master account, and only the
 *   master can block or delete another admin.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import './setup';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.REDIS_HOST;

const adminRoutes = require('../routes/admin');

const app = express();
app.use(express.json());
app.use('/api/admin', adminRoutes);

const db = () => mongoose.connection.db!;
const oid = () => new mongoose.Types.ObjectId();

const tokens = new Map<string, string>();
const bearer = (id: mongoose.Types.ObjectId) => `Bearer ${tokens.get(String(id))}`;

async function makeUser(name: string, role = 'user', extra: Record<string, unknown> = {}) {
    const _id = oid();
    await db().collection('users').insertOne({
        _id, name, email: `${name}-${_id}@x.test`, password: 'old-hash', role, roles: [role], tokenVersion: 0, ...extra,
    });
    tokens.set(String(_id), jwt.sign({ userId: String(_id), role, tv: 0 }, process.env.JWT_SECRET!));
    return _id;
}

const findUser = (id: mongoose.Types.ObjectId) => db().collection('users').findOne({ _id: id }) as Promise<any>;

let master: mongoose.Types.ObjectId;
let superAdmin: mongoose.Types.ObjectId;
let legacyAdmin: mongoose.Types.ObjectId;
let moderator: mongoose.Types.ObjectId;

beforeEach(async () => {
    master = await makeUser('master', 'admin', { adminRole: 'super_admin', isMasterAdmin: true });
    superAdmin = await makeUser('dev1', 'admin', { adminRole: 'super_admin' });
    legacyAdmin = await makeUser('dev2', 'admin'); // no level set
    moderator = await makeUser('mod', 'admin', { adminRole: 'moderator' });
});

describe('who can manage admin accounts', () => {
    it('/me tells the app whether this is the master', async () => {
        const me = await request(app).get('/api/admin/me').set('Authorization', bearer(master));
        expect(me.body.isMasterAdmin).toBe(true);
        const dev = await request(app).get('/api/admin/me').set('Authorization', bearer(superAdmin));
        expect(dev.body.isMasterAdmin).toBe(false);
    });

    it('refuses every non-master, including a super_admin and an admin with no level', async () => {
        for (const caller of [superAdmin, legacyAdmin, moderator]) {
            const list = await request(app).get('/api/admin/admins').set('Authorization', bearer(caller));
            expect(list.status).toBe(403);
            const level = await request(app).patch(`/api/admin/admins/${moderator}/level`)
                .set('Authorization', bearer(caller)).send({ adminRole: 'super_admin' });
            expect(level.status).toBe(403);
            const oldRoute = await request(app).patch(`/api/admin/users/${caller}/role`)
                .set('Authorization', bearer(caller)).send({ adminRole: 'super_admin' });
            expect(oldRoute.status).toBe(403);
            const active = await request(app).patch(`/api/admin/admins/${master}/active`)
                .set('Authorization', bearer(caller)).send({ active: false });
            expect(active.status).toBe(403);
            const pw = await request(app).post(`/api/admin/admins/${master}/password`)
                .set('Authorization', bearer(caller)).send({ password: 'hijacked-pass' });
            expect(pw.status).toBe(403);
        }
        expect((await findUser(moderator)).adminRole).toBe('moderator');
        expect((await findUser(master)).isBlocked).toBeFalsy();
    });

    it('lists every admin for the master, never with a password, and flags an unset level', async () => {
        await makeUser('customer');
        const res = await request(app).get('/api/admin/admins').set('Authorization', bearer(master));
        expect(res.status).toBe(200);
        const byName = Object.fromEntries(res.body.admins.map((a: any) => [a.name, a]));
        expect(Object.keys(byName).sort()).toEqual(['dev1', 'dev2', 'master', 'mod']);
        expect(res.body.admins[0].name).toBe('master');
        expect(byName.dev2).toMatchObject({ adminRole: 'super_admin', levelIsDefault: true, isActive: true });
        expect(byName.dev1.levelIsDefault).toBe(false);
        expect(JSON.stringify(res.body)).not.toContain('old-hash');
    });
});

describe('what the master can do', () => {
    it('changes a level, and records it in the audit trail', async () => {
        const res = await request(app).patch(`/api/admin/admins/${legacyAdmin}/level`)
            .set('Authorization', bearer(master)).send({ adminRole: 'moderator' });
        expect(res.status).toBe(200);
        expect((await findUser(legacyAdmin)).adminRole).toBe('moderator');
        const log: any = await db().collection('auditlogs').findOne({ entityId: legacyAdmin });
        expect(log).toMatchObject({ action: 'update', entityType: 'user' });
        expect(log.metadata).toMatchObject({ field: 'adminRole', from: null, to: 'moderator' });

        const bad = await request(app).patch(`/api/admin/admins/${legacyAdmin}/level`)
            .set('Authorization', bearer(master)).send({ adminRole: 'god' });
        expect(bad.status).toBe(400);
    });

    it('deactivates an admin, which ends their session, and reactivates them', async () => {
        const off = await request(app).patch(`/api/admin/admins/${superAdmin}/active`)
            .set('Authorization', bearer(master)).send({ active: false });
        expect(off.status).toBe(200);
        const after = await findUser(superAdmin);
        expect(after.isBlocked).toBe(true);
        expect(after.tokenVersion).toBe(1);
        const locked = await request(app).get('/api/admin/me').set('Authorization', bearer(superAdmin));
        expect(locked.status).toBe(401);

        const on = await request(app).patch(`/api/admin/admins/${superAdmin}/active`)
            .set('Authorization', bearer(master)).send({ active: true });
        expect(on.status).toBe(200);
        expect((await findUser(superAdmin)).isBlocked).toBe(false);
    });

    it('resets a password: the new one works, old sessions end, the audit row has no password', async () => {
        const short = await request(app).post(`/api/admin/admins/${superAdmin}/password`)
            .set('Authorization', bearer(master)).send({ password: 'short' });
        expect(short.status).toBe(400);

        const res = await request(app).post(`/api/admin/admins/${superAdmin}/password`)
            .set('Authorization', bearer(master)).send({ password: 'brand-new-pass' });
        expect(res.status).toBe(200);
        const after = await findUser(superAdmin);
        expect(await bcrypt.compare('brand-new-pass', after.password)).toBe(true);
        expect(after.tokenVersion).toBe(1);
        const log: any = await db().collection('auditlogs').findOne({ entityId: superAdmin });
        expect(JSON.stringify(log)).not.toContain('brand-new-pass');
    });

    it('cannot change a master account - not even its own', async () => {
        const level = await request(app).patch(`/api/admin/admins/${master}/level`)
            .set('Authorization', bearer(master)).send({ adminRole: 'moderator' });
        expect(level.status).toBe(403);
        const active = await request(app).patch(`/api/admin/admins/${master}/active`)
            .set('Authorization', bearer(master)).send({ active: false });
        expect(active.status).toBe(403);
    });

    it('only acts on admin accounts', async () => {
        const customer = await makeUser('customer');
        const res = await request(app).patch(`/api/admin/admins/${customer}/level`)
            .set('Authorization', bearer(master)).send({ adminRole: 'admin' });
        expect(res.status).toBe(404);
        expect((await findUser(customer)).adminRole).toBeUndefined();
    });
});

describe('the general block / delete routes', () => {
    it('no one can block or delete the master', async () => {
        for (const caller of [master, superAdmin, legacyAdmin, moderator]) {
            const block = await request(app).put(`/api/admin/users/${master}/block`).set('Authorization', bearer(caller));
            expect(block.status).toBe(403);
        }
        const del = await request(app).delete(`/api/admin/users/${master}`).set('Authorization', bearer(superAdmin));
        expect(del.status).toBe(403);
        const after = await findUser(master);
        expect(after).toBeTruthy();
        expect(after.isBlocked).toBeFalsy();
    });

    it('only the master can block another admin', async () => {
        const byDev = await request(app).put(`/api/admin/users/${legacyAdmin}/block`).set('Authorization', bearer(superAdmin));
        expect(byDev.status).toBe(403);
        const byMaster = await request(app).put(`/api/admin/users/${legacyAdmin}/block`).set('Authorization', bearer(master));
        expect(byMaster.status).toBe(200);
    });

    it('ordinary users can still be blocked by any admin, moderators included', async () => {
        const customer = await makeUser('customer');
        const res = await request(app).put(`/api/admin/users/${customer}/block`).set('Authorization', bearer(moderator));
        expect(res.status).toBe(200);
        expect((await findUser(customer)).isBlocked).toBe(true);
    });
});

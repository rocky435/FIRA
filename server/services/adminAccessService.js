// @ts-check
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const User = require('../models/User');
const adminService = require('./adminService');

/**
 * The master account's control over the other admin accounts: who has admin
 * access, at what level, whether they can still sign in, and their password.
 *
 * Every function here is reached only through masterOnly (routes/admin.js);
 * the checks below are about the TARGET account, so a master can never be
 * demoted, deactivated or re-passworded through these routes - including by
 * another master or by itself.
 */

const LEVELS = ['super_admin', 'admin', 'moderator'];
const MIN_PASSWORD_LENGTH = 8;

// Anyone who can get into the admin app: the role check in middleware/auth.js
// accepts either the legacy scalar `role` or the `roles` array.
const ADMIN_FILTER = { $or: [{ role: 'admin' }, { roles: 'admin' }] };

function httpError(status, message) {
    const err = /** @type {Error & { status: number }} */ (new Error(message));
    err.status = status;
    return err;
}

/**
 * Load an admin account the master is about to change, refusing a master
 * target and any account that has no admin access.
 *
 * @param {string} targetId
 */
async function loadChangeableAdmin(targetId) {
    if (!mongoose.isValidObjectId(targetId)) throw httpError(404, 'Admin account not found');
    const target = await User.findOne({ _id: targetId, ...ADMIN_FILTER })
        .select('name email adminRole isMasterAdmin isBlocked').lean();
    if (!target) throw httpError(404, 'Admin account not found');
    if (target.isMasterAdmin) throw httpError(403, 'The master account cannot be changed here');
    return target;
}

const adminAccessService = {
    LEVELS,
    MIN_PASSWORD_LENGTH,

    /** Every account with admin access, master first, then by name. */
    async listAdmins() {
        const admins = await User.find(ADMIN_FILTER)
            .select('name email adminRole isMasterAdmin isBlocked lastLoginAt createdAt')
            .sort({ isMasterAdmin: -1, name: 1 })
            .lean();
        return admins.map((a) => ({
            _id: a._id,
            name: a.name,
            email: a.email,
            // An admin with no level set is treated as super_admin by roleGuard.
            // Shown as such, flagged, so the master can see who still has full
            // access only by default and give them a level.
            adminRole: a.adminRole || 'super_admin',
            levelIsDefault: !a.adminRole,
            isMasterAdmin: Boolean(a.isMasterAdmin),
            isActive: !a.isBlocked,
            lastLoginAt: a.lastLoginAt || null,
            createdAt: a.createdAt || null,
        }));
    },

    /**
     * @param {string} targetId
     * @param {string} level
     * @param {any} master - req.user
     */
    async setLevel(targetId, level, master) {
        if (!LEVELS.includes(level)) {
            throw httpError(400, `Invalid level. Must be one of: ${LEVELS.join(', ')}`);
        }
        const target = await loadChangeableAdmin(targetId);
        const from = target.adminRole || null;
        await User.updateOne({ _id: target._id }, { $set: { adminRole: level } });
        await adminService.recordAdminAction({
            adminUser: master._id,
            action: 'update',
            entityType: 'user',
            entityId: target._id,
            metadata: { name: target.name, email: target.email, field: 'adminRole', from, to: level },
        });
        return { _id: target._id, adminRole: level };
    },

    /**
     * Deactivate (block and sign out everywhere) or reactivate an admin account.
     *
     * @param {string} targetId
     * @param {boolean} active
     * @param {any} master - req.user
     */
    async setActive(targetId, active, master) {
        const target = await loadChangeableAdmin(targetId);
        const from = !target.isBlocked;
        // Deactivating ends every open session now, not when the token expires.
        await User.updateOne(
            { _id: target._id },
            active ? { $set: { isBlocked: false } } : { $set: { isBlocked: true }, $inc: { tokenVersion: 1 } }
        );
        await adminService.recordAdminAction({
            adminUser: master._id,
            action: active ? 'unblock' : 'block',
            entityType: 'user',
            entityId: target._id,
            metadata: { name: target.name, email: target.email, field: 'isBlocked', from: !from, to: !active },
        });
        return { _id: target._id, isActive: active };
    },

    /**
     * Set a new password for an admin account and sign it out everywhere. The
     * password itself is never stored in the audit trail.
     *
     * @param {string} targetId
     * @param {string} newPassword
     * @param {any} master - req.user
     */
    async resetPassword(targetId, newPassword, master) {
        if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
            throw httpError(400, `The new password must be at least ${MIN_PASSWORD_LENGTH} characters`);
        }
        const target = await loadChangeableAdmin(targetId);
        const salt = await bcrypt.genSalt(10);
        const password = await bcrypt.hash(newPassword, salt);
        await User.updateOne({ _id: target._id }, { $set: { password }, $inc: { tokenVersion: 1 } });
        await adminService.recordAdminAction({
            adminUser: master._id,
            action: 'update',
            entityType: 'user',
            entityId: target._id,
            metadata: { name: target.name, email: target.email, field: 'password' },
        });
        return { _id: target._id };
    },

    /**
     * For the general user routes (block, unblock, delete): admin accounts are
     * the master's to manage, and the master account is nobody's.
     *
     * @param {string} targetId
     * @param {any} caller - req.user
     */
    async assertMayActOnUser(targetId, caller) {
        if (!mongoose.isValidObjectId(targetId)) return;
        const target = await User.findById(targetId).select('role roles isMasterAdmin').lean();
        if (!target) return; // the route's own lookup reports not-found
        if (target.isMasterAdmin) throw httpError(403, 'The master account cannot be changed here');
        const isAdmin = target.role === 'admin' || (Array.isArray(target.roles) && target.roles.includes('admin'));
        if (isAdmin && !(caller && caller.isMasterAdmin)) {
            throw httpError(403, 'Only the master account can block or delete admin accounts');
        }
    },
};

module.exports = adminAccessService;

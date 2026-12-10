const express = require('express');
const { z } = require('zod');
const router = express.Router();
const adminService = require('../services/adminService');
const earningsService = require('../services/earningsService');
const settlementService = require('../services/settlementService');
const commissionService = require('../services/commissionService');
const identityService = require('../services/identityService');
const adminAuth = require('../middleware/adminAuth');
const roleGuard = require('../middleware/roleGuard');
const masterOnly = require('../middleware/masterOnly');
const adminAccessService = require('../services/adminAccessService');
const validate = require('../middleware/validate');
const { invalidateCache } = require('../middleware/httpCache');
const User = require('../models/User');

// Gate EVERY admin route behind a valid token + admin role.
// Applied with router.use rather than per-route so a route added later cannot
// accidentally ship unprotected - which is exactly how this whole router ended
// up publicly readable in the first place.
router.use(adminAuth);

// The signed-in admin and their level (super_admin / admin / moderator), so the
// admin app can show the menu that level is allowed. The login token does not
// carry the level, and the level can change between logins; the server's own
// checks (roleGuard) never rely on this.
router.get('/me', (req, res) => {
    const u = req.user;
    res.json({ _id: u._id, name: u.name, email: u.email, adminRole: u.adminRole || null, isMasterAdmin: Boolean(u.isMasterAdmin) });
});

// ================== ALERTS ON ADMINS' DEVICES ==================
// Web Push to the installed admin app (services/adminAlertService.js). The key
// to subscribe with is the server's own VAPID public key, served here so the
// admin app never carries a copy that could drift from it.
const pushService = require('../services/pushService');

router.get('/alerts/public-key', (req, res) => {
    const publicKey = pushService.getPublicKey();
    if (!publicKey || !pushService.isEnabled()) {
        return res.status(503).json({ error: 'Alerts are not set up on this server (VAPID keys missing).' });
    }
    res.json({ publicKey });
});

// Turn alerts on for this device: { subscription } from PushManager.subscribe().
router.post('/alerts/subscribe', async (req, res) => {
    try {
        await pushService.saveSubscription(req.user._id, req.body && req.body.subscription, req.header('User-Agent') || null, 'admin');
        res.status(201).json({ success: true });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Turn alerts off for this device: { endpoint }.
router.post('/alerts/unsubscribe', async (req, res) => {
    try {
        res.json({ success: true, ...(await pushService.removeSubscription(req.body && req.body.endpoint)) });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Send a test alert to every device this admin turned alerts on for, and say
// what each device's push service (Apple, Google...) answered.
router.post('/alerts/test', async (req, res) => {
    try {
        const result = await pushService.sendToUser(req.user._id, {
            title: 'FIRA Admin alerts are on',
            body: "You'll get alerts like this when something needs you.",
            url: '/',
            tag: 'fira-admin-test',
        }, { app: 'admin' });
        if (result.skipped) return res.status(503).json({ error: 'Alerts are not set up on this server (VAPID keys missing).', ...result });
        if (!result.results || result.results.length === 0) {
            return res.status(404).json({ error: 'Alerts are not turned on for any of your devices yet.', ...result });
        }
        res.json({ success: result.sent > 0, ...result });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ================== DASHBOARD ==================
router.get('/stats', async (req, res) => {
    try {
        const stats = await adminService.getStats();
        res.json(stats);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Transfers already made to organisers or venue owners (the "Past" tab).
router.get('/payout-history', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        res.json(await adminService.getPayoutHistory(req.query));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Every payment: successful, failed, refunded, pending.
router.get('/payments', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        res.json(await adminService.getPayments(req.query));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// The Razorpay fee rate the admin panel shows deductions with (estimate).
router.get('/gateway-fee', (req, res) => {
    res.json(adminService.getGatewayFee());
});

// The top bar's universal search.
router.get('/search', async (req, res) => {
    try {
        res.json(await adminService.search(req.query.q, req.user.adminRole || null));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ================== USERS ==================
router.get('/users', async (req, res) => {
    try {
        const result = await adminService.getAllUsers(req.query);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Before /users/:id, which would otherwise take "signups" as an id.
router.get('/users/signups', async (req, res) => {
    try {
        res.json(await adminService.getSignups());
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/users/:id', async (req, res) => {
    try {
        const user = await adminService.getUserById(req.params.id);
        res.json(user);
    } catch (error) {
        res.status(404).json({ error: error.message });
    }
});

// GET /api/admin/users/:id/gov-id - The user's government ID, for verifying a
// venue owner: type, number, and a link to the document that works for 10
// minutes. The document itself is private in storage.
// Also carries the PAN and both review states (services/identityService.js);
// the flat govId* fields are kept for older admin builds.
router.get('/users/:id/gov-id', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const identity = await identityService.getForAdmin(req.params.id);
        res.set('Cache-Control', 'no-store');
        res.json({
            ...identity,
            govIdType: identity.govId.type,
            govIdNumber: identity.govId.number,
            govIdVerified: identity.govId.status === 'verified',
            documentUrl: identity.govId.documentUrl,
        });
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// ================== ID CHECKS ==================
// Venue owners' government IDs and organisers' PANs waiting for a decision.
router.get('/identity-checks', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json({ users: await identityService.listPending({ limit: req.query.limit }) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// PUT /api/admin/users/:id/identity/:kind/review - kind 'gov-id' | 'pan',
// { action: 'verify' | 'reject', reason } (reason required to reject).
router.put('/users/:id/identity/:kind/review', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const { action, reason } = req.body || {};
        const identity = await identityService.review(req.params.id, req.params.kind, { action, reason }, req.user._id);
        res.json(identity);
    } catch (error) {
        const body = { error: error.message };
        if (error.field) body.field = error.field;
        res.status(error.status || 500).json(body);
    }
});

// Admin accounts are the master's to manage (adminAccessService), and the
// master account is nobody's: checked before block, unblock and delete.
async function guardUserTarget(req, res, next) {
    try {
        await adminAccessService.assertMayActOnUser(req.params.id, req.user);
        next();
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
}

router.put('/users/:id/block', guardUserTarget, async (req, res) => {
    try {
        const user = await adminService.blockUser(req.params.id, req.user._id);
        res.json(user);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.put('/users/:id/unblock', guardUserTarget, async (req, res) => {
    try {
        const user = await adminService.unblockUser(req.params.id, req.user._id);
        res.json(user);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Destructive: irreversible cascade delete of the account and everything it
// owns. Moderators are excluded (roleGuard) - block/unblock is their ceiling.
router.delete('/users/:id', roleGuard(['super_admin', 'admin']), guardUserTarget, async (req, res) => {
    try {
        const result = await adminService.deleteUser(req.params.id, req.user._id);
        res.json(result);
    } catch (error) {
        res.status(error.status || (error.message === 'User not found' ? 404 : 400))
            .json({ error: error.message, ...(error.blockers ? { blockers: error.blockers } : {}) });
    }
});

// ================== VENUES ==================
router.get('/venues', async (req, res) => {
    try {
        const result = await adminService.getVenues(req.query);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Venue owners with their venues + payout bank details (admin-only read, Flow 8.6).
router.get('/venue-owners', async (req, res) => {
    try {
        const result = await adminService.getVenueOwners(req.query);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Everyone who organises events, with their events, PAN status and bank details.
// Bank details and PAN: admins and super admins only.
// Remove someone's venue-owner side, keeping their account (they apply again to host).
router.delete('/venue-owners/:id', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        res.json(await adminService.removeVenueOwnerAccess(req.params.id, req.user._id));
    } catch (error) {
        res.status(error.status || 400).json({ error: error.message });
    }
});

router.get('/event-organisers', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        res.json(await adminService.getEventOrganisers(req.query));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/venues/:id', async (req, res) => {
    try {
        const venue = await adminService.getVenueById(req.params.id);
        res.json(venue);
    } catch (error) {
        res.status(404).json({ error: error.message });
    }
});

router.put('/venues/:id/status', async (req, res) => {
    try {
        const { status } = req.body;
        if (!['pending', 'approved', 'rejected', 'blocked'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }
        const venue = await adminService.updateVenueStatus(req.params.id, status, req.user._id);
        res.json(venue);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Soft delete - drops the venue from every public and admin listing while
// keeping bookings/payout history intact. Same cache invalidation as the
// owner-facing DELETE /venues/:id so public pages don't serve a dead listing.
router.delete('/venues/:id', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const result = await adminService.deleteVenue(req.params.id, req.user._id);
        await invalidateCache('venues');
        res.json(result);
    } catch (error) {
        res.status(error.status || (error.message === 'Venue not found' ? 404 : 400))
            .json({ error: error.message, ...(error.events ? { events: error.events } : {}) });
    }
});

// ================== VENUE BOOKINGS ==================
// Every booking across every venue, newest first (adminService.getBookings).
router.get('/bookings', async (req, res) => {
    try {
        res.json(await adminService.getBookings(req.query));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// ================== EVENTS ==================
router.get('/events', async (req, res) => {
    try {
        const result = await adminService.getEvents(req.query);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/events/:id', async (req, res) => {
    try {
        const event = await adminService.getEventById(req.params.id);
        res.json(event);
    } catch (error) {
        res.status(404).json({ error: error.message });
    }
});

router.put('/events/:id/status', async (req, res) => {
    try {
        const { status } = req.body;
        if (!['pending', 'upcoming', 'approved', 'rejected', 'blocked', 'cancelled'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }
        const event = await adminService.updateEventStatus(req.params.id, status, req.user._id);
        // A blocked event must leave the public lists now, not when the cache expires.
        await invalidateCache('events');
        res.json(event);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Lift a block. Admin staff only (this router); organisers have no way to
// unblock their own event and are told to contact FIRA when it is blocked.
router.post('/events/:id/unblock', async (req, res) => {
    try {
        const event = await adminService.unblockEvent(req.params.id, req.user._id);
        await invalidateCache('events');
        res.json(event);
    } catch (error) {
        res.status(error.message === 'Event not found' ? 404 : 400).json({ error: error.message });
    }
});

// Soft delete - see DELETE /venues/:id. Does not refund ticket holders; that
// is the cancel flow's job.
router.delete('/events/:id', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const result = await adminService.deleteEvent(req.params.id, req.user._id);
        await invalidateCache('events');
        res.json(result);
    } catch (error) {
        res.status(error.message === 'Event not found' ? 404 : 400).json({ error: error.message });
    }
});

// ================== BRANDS ==================
router.get('/brands', async (req, res) => {
    try {
        const result = await adminService.getBrands(req.query);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/brands/:id', async (req, res) => {
    try {
        const brand = await adminService.getBrandById(req.params.id);
        res.json(brand);
    } catch (error) {
        res.status(404).json({ error: error.message });
    }
});

router.put('/brands/:id/status', async (req, res) => {
    try {
        const { status } = req.body;
        if (!['pending', 'approved', 'rejected', 'blocked'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }
        const brand = await adminService.updateBrandStatus(req.params.id, status, req.user._id);
        res.json(brand);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Hard delete, gated to admins: it removes the profile and resets the owner's
// verified badge so they can re-apply. Destructive and irreversible, so it is not
// left open to every authenticated staff role the way the status change is.
router.delete('/brands/:id', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const result = await adminService.deleteBrand(req.params.id, req.user._id);
        res.json(result);
    } catch (error) {
        const status = error.message === 'Brand not found' ? 404 : 500;
        res.status(status).json({ error: error.message });
    }
});

// ================== FEATURED TOGGLE ==================
router.patch('/events/:id/featured', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const { isFeatured } = req.body;
        if (typeof isFeatured !== 'boolean') {
            return res.status(400).json({ error: 'isFeatured must be a boolean' });
        }
        const event = await adminService.toggleFeatured(req.params.id, isFeatured, req.user._id);
        res.json(event);
    } catch (error) {
        if (error.message.includes('approved or upcoming')) {
            return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: error.message });
    }
});

// ================== AUDIT TRAIL ==================
router.get('/audit-trail', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const result = await adminService.getAuditTrail(req.query);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// The audit trail and money records (payments, payouts, settlements) are
// permanent: there is deliberately no route that deletes or wipes them.

// ================== ADMIN ROLE ASSIGNMENT ==================

// The master account (User.isMasterAdmin) alone sees and changes the other
// admin accounts. Levels used to be changeable by any super_admin - and by any
// admin with no level set, which roleGuard treats as super_admin - so the
// people being managed could also change their own level, or the master's.

router.get('/admins', masterOnly, async (req, res) => {
    try {
        res.json({ admins: await adminAccessService.listAdmins() });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.patch('/admins/:id/level', masterOnly, async (req, res) => {
    try {
        res.json(await adminAccessService.setLevel(req.params.id, req.body && req.body.adminRole, req.user));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

router.patch('/admins/:id/active', masterOnly, async (req, res) => {
    try {
        const active = req.body && req.body.active;
        if (typeof active !== 'boolean') return res.status(400).json({ error: '`active` must be true or false' });
        res.json(await adminAccessService.setActive(req.params.id, active, req.user));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

router.post('/admins/:id/password', masterOnly, async (req, res) => {
    try {
        res.json(await adminAccessService.resetPassword(req.params.id, req.body && req.body.password, req.user));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// Older route for the same change, kept for any caller still using it; now
// master-only like the routes above.
router.patch('/users/:id/role', masterOnly, async (req, res) => {
    try {
        res.json(await adminAccessService.setLevel(req.params.id, req.body && req.body.adminRole, req.user));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// ================== EARNINGS & PAYOUTS (read-only) ==================
// Read-only reporting surfaces delegating to earningsService (the single
// aggregator). GET-only: no route here creates, edits, or deletes any record
// (Requirement 11.6). The whole router already sits behind adminAuth
// (router.use above); roleGuard(['super_admin','admin']) additionally rejects a
// moderator (Requirement 11.2). On any service failure the request maps to the
// status the error carries (e.g. a fail-closed compute error) or 500 with an
// { error } body, matching the existing admin route error style — never a
// partial or stale total.

// Aggregate overview: six headline figures + reconciliation block, optionally
// scoped to an inclusive createdAt range applied identically to every figure.
router.get('/earnings/overview', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const overview = await earningsService.getAdminOverview({ from: req.query.from, to: req.query.to });
        res.json(overview);
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// Who is owed money across every venue and event, most owed first - the
// payout to-do list (settlementService.getPayoutQueue). Read-only; paying is
// still recorded per listing through the settlement routes below.
router.get('/earnings/payout-queue', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const kind = req.query.kind && req.query.kind !== 'all' ? String(req.query.kind) : undefined;
        res.json(await settlementService.getPayoutQueue({ kind }));
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// Per-recipient payable breakdown, partitioned by Payout type, same optional range.
router.get('/earnings/recipients', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const breakdown = await earningsService.getRecipientBreakdown({ from: req.query.from, to: req.query.to });
        res.json(breakdown);
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// Payout lifecycle list, optionally filtered by status. `status` may be repeated
// (?status=pending&status=failed) or comma-separated (?status=pending,failed);
// absent → undefined so getPayoutList applies no filter.
router.get('/earnings/payouts', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        let statuses;
        const raw = req.query.status;
        if (raw != null) {
            const list = (Array.isArray(raw) ? raw : String(raw).split(','))
                .map((s) => String(s).trim())
                .filter(Boolean);
            if (list.length) statuses = list;
        }
        const payouts = await earningsService.getPayoutList({ statuses });
        res.json(payouts);
    } catch (error) {
        res.status(error.status || 500).json({ error: error.message });
    }
});

// ================== PER-LISTING SETTLEMENT ==================
// The platform's first money-write routes. Everything above in this section is
// read-only reporting; these three read a listing's settlement ledger and append
// to it. All the money decisions (validation, the over-settlement guard, the
// audit write, idempotency, append-only correction) live in settlementService —
// a handler here only maps params in and the service's error out.

// The money-write role check. roleGuard on its own is NOT sufficient here: it
// deliberately calls next() when `adminRole` is falsy (documented backward
// compatibility for legacy admins predating the sub-role system), so an
// authenticated admin session carrying no sub-role would pass
// roleGuard(['super_admin','admin']) and reach these routes. That fallback is
// load-bearing for the routes it was written for — a legacy admin locked out of
// the audit trail or the delete routes is a real regression — so it is left
// alone and the role is named explicitly here instead (Requirements 11.1–11.3).
// This is strictly stronger than roleGuard's allow-list, so roleGuard is not
// also listed on these routes: two guards where one decides is one guard nobody
// reads.
// ponytail: replace with roleGuard once every admin account carries an
// adminRole and roleGuard's fallback can be dropped. Note that roleGuard's own
// self-check (server/middleware/roleGuard.test.js) already asserts the strict
// behaviour and currently fails against the permissive implementation.
const settlementRoleGuard = (req, res, next) => {
    const adminRole = req.user && req.user.adminRole;
    if (adminRole !== 'super_admin' && adminRole !== 'admin') {
        return res.status(403).json({ error: 'Insufficient permissions for this action' });
    }
    next();
};

// Request bodies are validated by zod before the service is reached, so a
// malformed body never becomes a money decision. z.object strips unknown keys,
// which also means a caller cannot smuggle `isOverSettlement` or `recordedBy`
// into the stored row.
const entrySchema = z.object({
    settledAmount: z.number().int().positive(),
    settlementReference: z.string().trim().min(1),
    settledAt: z.coerce.date(),
    method: z.enum(['manual', 'gateway']).optional(),
    adminNotes: z.string().trim().optional(),
    idempotencyKey: z.string().trim().min(1),
    override: z.boolean().optional(),
    overrideReason: z.string().trim().optional(),
});

const reversalSchema = z.object({
    reason: z.string().trim().min(1),
});

// The service throws Errors carrying `status`, and the decision helpers attach
// `field` / `code` plus, for an over-settlement, the three figures the admin
// needs to correct the submission. Same shape as the earnings routes above, with
// those extras passed through rather than dropped (Requirement 5.2).
function sendSettlementError(res, error) {
    const body = { error: error.message };
    if (error.field) body.field = error.field;
    // Only a decision code, never a driver's numeric one.
    if (typeof error.code === 'string') body.code = error.code;
    if (error.code === 'over_settlement') {
        body.netPayable = error.netPayable;
        body.settledToDate = error.settledToDate;
        body.maxRecordable = error.maxRecordable;
    }
    res.status(error.status || 500).json(body);
}

const settlementAdmin = (req) => ({ _id: req.user._id, name: req.user.name, adminRole: req.user.adminRole });

/**
 * Event earnings go to the organiser, and are paid out only to an organiser
 * whose PAN an admin has verified (services/identityService.js). Venues need
 * no check here: a venue is approved only once its owner's ID is verified.
 * Returns null when nothing is required.
 */
async function payoutCheckFor(kind, listingId) {
    if (kind !== 'event') return null;
    const mongoose = require('mongoose');
    if (!mongoose.isValidObjectId(listingId)) return null;
    const event = await require('../models/Event').findById(listingId).select('organizer').lean();
    if (!event || !event.organizer) return null;
    const organizer = await User.findById(event.organizer).select('panStatus panNumber panDocument').lean();
    return {
        required: 'pan',
        userId: String(event.organizer),
        status: identityService.statusOf(organizer, 'pan'),
    };
}

// Listing_Stats + the ledger + the derived state (Requirements 1, 2, 3, 11.1).
// Read-only, so it uses the standard roleGuard (which lets legacy admins
// without an explicit adminRole through) rather than the strict
// settlementRoleGuard. An admin who can SEE an event but not its settlement is
// a worse experience than one who can see it but not write entries.
router.get('/listings/:kind/:id/settlement', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        const settlement = await settlementService.getListingSettlement({ kind: req.params.kind, listingId: req.params.id });
        const [payoutCheck, payTo] = await Promise.all([
            payoutCheckFor(req.params.kind, req.params.id),
            // The full account, for the admin making the transfer.
            settlementService.getPayTo(req.params.kind, req.params.id),
        ]);
        res.json({ ...settlement, payoutCheck, payTo });
    } catch (error) {
        sendSettlementError(res, error);
    }
});

// ================== FIRA COMMISSION (from owners) ==================
// The percentage of an organiser's or venue owner's share that FIRA keeps when
// it pays them (services/commissionService.js). Separate from the platform fee
// buyers pay. Admin-only - nothing here reaches owners or the website. Setting
// a rate changes what is owed, so it takes the same strict role check as
// recording a settlement.

// A person's rate and how each of their listings stands.
router.get('/users/:id/commission', roleGuard(['super_admin', 'admin']), async (req, res) => {
    try {
        res.json(await commissionService.describeOwner(req.params.id));
    } catch (error) {
        sendSettlementError(res, error);
    }
});

// Set a person's rate: { percentage: number | null }.
router.patch('/users/:id/commission', settlementRoleGuard, async (req, res) => {
    try {
        res.json(await commissionService.setOwnerRate({
            userId: req.params.id,
            percentage: req.body ? req.body.percentage : undefined,
            adminUserId: req.user._id,
        }));
    } catch (error) {
        sendSettlementError(res, error);
    }
});

// Set one listing's rate: { percentage: number | null } (null = back to the
// owner's rate). Answers with the listing's settlement, as the GET above does,
// so the panel shows the new figures at once.
router.patch('/listings/:kind/:id/commission', settlementRoleGuard, async (req, res) => {
    try {
        const settlement = await commissionService.setListingRate({
            kind: req.params.kind,
            listingId: req.params.id,
            percentage: req.body ? req.body.percentage : undefined,
            adminUserId: req.user._id,
        });
        const [payoutCheck, payTo] = await Promise.all([
            payoutCheckFor(req.params.kind, req.params.id),
            settlementService.getPayTo(req.params.kind, req.params.id),
        ]);
        res.json({ ...settlement, payoutCheck, payTo });
    } catch (error) {
        sendSettlementError(res, error);
    }
});

// Record one real transfer (Requirements 4, 5, 6, 8, 10, 11.2).
router.post('/listings/:kind/:id/settlement/entries', settlementRoleGuard, validate(entrySchema), async (req, res) => {
    try {
        const check = await payoutCheckFor(req.params.kind, req.params.id);
        if (check && check.status !== 'verified') {
            return res.status(409).json({
                error: "The organiser's PAN is not verified yet. Verify it in ID Checks before paying out.",
                code: 'pan_not_verified',
                payoutCheck: check,
            });
        }
        const result = await settlementService.recordEntry({
            kind: req.params.kind,
            listingId: req.params.id,
            input: req.body,
            admin: settlementAdmin(req),
        });
        res.json(result);
    } catch (error) {
        sendSettlementError(res, error);
    }
});

// Correct a recorded transfer by appending its reversal — never by editing or
// deleting the original (Requirement 7).
router.post('/listings/:kind/:id/settlement/entries/:entryId/reversal', settlementRoleGuard, validate(reversalSchema), async (req, res) => {
    try {
        const result = await settlementService.recordReversal({
            kind: req.params.kind,
            listingId: req.params.id,
            entryId: req.params.entryId,
            reason: req.body.reason,
            admin: settlementAdmin(req),
        });
        res.json(result);
    } catch (error) {
        sendSettlementError(res, error);
    }
});

module.exports = router;

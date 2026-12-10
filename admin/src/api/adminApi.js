const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api/admin';
const MAIN_API_BASE = API_BASE.replace(/\/admin$/, '');

export const ADMIN_TOKEN_KEY = 'fira_admin_token';

/**
 * Every admin request now carries the JWT issued by /api/auth/login. The
 * server checks the token AND the admin role, so nothing here is a security
 * boundary - it just avoids pointless 401s.
 */
function authHeaders(extra = {}) {
    const token = localStorage.getItem(ADMIN_TOKEN_KEY);
    return {
        ...extra,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
}

/**
 * Single place where responses are turned into data or errors.
 *
 * ONLY a 401 clears the session. 401 means the token is missing, invalid or
 * expired - the session genuinely has to be re-established. A 403 means the
 * token is fine but this account's role is not allowed to do THIS one action
 * (e.g. a moderator hitting an admin-only delete, or a settlement route that
 * needs an explicit adminRole). Treating 403 as "session expired" - clearing the
 * token and reloading the whole page - logged admins out mid-session on any
 * forbidden action and made every such action look like a full-page reload.
 * A 403 now surfaces as a normal error the caller can show inline, session intact.
 */
async function handle(res, fallbackMessage) {
    if (res.status === 401) {
        localStorage.removeItem(ADMIN_TOKEN_KEY);
        localStorage.removeItem('fira_admin_auth');
        if (typeof window !== 'undefined') window.location.reload();
        throw new Error('Your admin session has expired. Please sign in again.');
    }
    if (!res.ok) {
        let message = fallbackMessage;
        let body = null;
        try {
            body = await res.json();
            if (body?.error) message = body.error;
        } catch {
            // non-JSON error body; keep the fallback
        }
        const error = new Error(message);
        // Structured rejections (e.g. the settlement over-settlement guard, which
        // returns code/netPayable/maxRecordable) are unusable if only the message
        // survives. Callers that don't care keep reading `.message` as before.
        error.status = res.status;
        error.body = body;
        throw error;
    }
    return res.json();
}

const adminApi = {
    // ================== AUTH ==================
    async login(email, password) {
        const res = await fetch(`${MAIN_API_BASE}/auth/login`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ email, password }),
        });
        const data = await handle(res, 'Invalid email or password');
        if (data?.token) localStorage.setItem(ADMIN_TOKEN_KEY, data.token);
        return data;
    },

    logout() {
        localStorage.removeItem(ADMIN_TOKEN_KEY);
    },

    // Slide the admin session forward: trade a still-valid token for a fresh
    // 7-day one so a long-lived tab never hits the hard expiry cliff. Does NOT
    // go through handle() - a failed refresh must not clear the token or reload
    // the page; it just leaves the current token in place until it genuinely
    // expires, at which point the next real request handles the 401.
    async refresh() {
        const token = localStorage.getItem(ADMIN_TOKEN_KEY);
        if (!token) return null;
        const res = await fetch(`${MAIN_API_BASE}/auth/refresh`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data?.token) localStorage.setItem(ADMIN_TOKEN_KEY, data.token);
        return data;
    },
    // ================== ALERTS ON THIS DEVICE ==================
    async getAlertsKey() {
        const res = await fetch(`${API_BASE}/alerts/public-key`, { headers: authHeaders() });
        return handle(res, 'Alerts are not available');
    },
    async subscribeAlerts(subscription) {
        const res = await fetch(`${API_BASE}/alerts/subscribe`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ subscription }),
        });
        return handle(res, 'Could not turn on alerts');
    },
    async unsubscribeAlerts(endpoint) {
        const res = await fetch(`${API_BASE}/alerts/unsubscribe`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ endpoint }),
        });
        return handle(res, 'Could not turn off alerts');
    },
    async testAlerts() {
        const res = await fetch(`${API_BASE}/alerts/test`, { method: 'POST', headers: authHeaders() });
        return handle(res, 'Could not send a test alert');
    },

    /** The signed-in admin and their level. */
    async getMe() {
        const res = await fetch(`${API_BASE}/me`, { headers: authHeaders() });
        return handle(res, 'Failed to load your account');
    },

    // ================== ADMIN ACCESS (master account only) ==================
    async getAdmins() {
        const res = await fetch(`${API_BASE}/admins`, { headers: authHeaders() });
        return handle(res, 'Failed to load admin accounts');
    },

    async setAdminLevel(userId, adminRole) {
        const res = await fetch(`${API_BASE}/admins/${userId}/level`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ adminRole }),
        });
        return handle(res, 'Failed to change the level');
    },

    async setAdminActive(userId, active) {
        const res = await fetch(`${API_BASE}/admins/${userId}/active`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ active }),
        });
        return handle(res, active ? 'Failed to reactivate' : 'Failed to deactivate');
    },

    async resetAdminPassword(userId, password) {
        const res = await fetch(`${API_BASE}/admins/${userId}/password`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ password }),
        });
        return handle(res, 'Failed to reset the password');
    },

    // ================== DASHBOARD ==================
    async getStats() {
        const res = await fetch(`${API_BASE}/stats`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch stats');
    },

    /** The top bar's universal search: people, events, venues and creators. */
    async search(q) {
        const res = await fetch(`${API_BASE}/search?${new URLSearchParams({ q })}`, { headers: authHeaders() });
        return handle(res, 'Search failed');
    },

    /** Every payment: status all/success/failed/refunded/pending, kind all/ticket/venue, search, page. */
    async getPayments(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/payments?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch payments');
    },

    /** Transfers already made: kind 'event' (organisers) or 'venue' (venue owners), search, page. */
    async getPayoutHistory(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/payout-history?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch past payouts');
    },

    /** The Razorpay fee rate (percent) the admin panel estimates deductions with. */
    async getGatewayFee() {
        const res = await fetch(`${API_BASE}/gateway-fee`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch the Razorpay fee rate');
    },

    // ================== USERS ==================
    async getUsers(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/users?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch users');
    },

    /** Twelve months of sign-ups and the all-time total, for the Users page. */
    async getSignups() {
        const res = await fetch(`${API_BASE}/users/signups`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch sign-ups');
    },

    async getUserById(userId) {
        const res = await fetch(`${API_BASE}/users/${userId}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch user');
    },

    // The user's government ID, with a document link that works for 10 minutes.
    async getGovId(userId) {
        const res = await fetch(`${API_BASE}/users/${userId}/gov-id`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch ID document');
    },

    // ================== ID CHECKS ==================
    // Government IDs (venue owners) and PANs (organisers) waiting for review.
    async getIdentityChecks() {
        const res = await fetch(`${API_BASE}/identity-checks`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch ID checks');
    },

    // kind 'gov-id' | 'pan'; action 'verify' | 'reject' (reject needs a reason,
    // which the user is shown). Returns the user's updated identity.
    async reviewIdentity(userId, kind, action, reason = '') {
        const res = await fetch(`${API_BASE}/users/${userId}/identity/${kind}/review`, {
            method: 'PUT',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action, reason }),
        });
        return handle(res, `Failed to ${action} ${kind === 'pan' ? 'PAN' : 'ID'}`);
    },

    async blockUser(userId) {
        const res = await fetch(`${API_BASE}/users/${userId}/block`, { method: 'PUT', headers: authHeaders() });
        return handle(res, 'Failed to block user');
    },

    async unblockUser(userId) {
        const res = await fetch(`${API_BASE}/users/${userId}/unblock`, { method: 'PUT', headers: authHeaders() });
        return handle(res, 'Failed to unblock user');
    },

    async deleteUser(userId) {
        const res = await fetch(`${API_BASE}/users/${userId}`, { method: 'DELETE', headers: authHeaders() });
        return handle(res, 'Failed to delete user');
    },

    // ================== VENUES ==================
    async getVenues(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/venues?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch venues');
    },

    async getVenueById(venueId) {
        const res = await fetch(`${API_BASE}/venues/${venueId}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch venue');
    },

    async getVenueOwners(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/venue-owners?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch venue owners');
    },

    /** Remove someone's venue-owner side; their account stays and they can apply again. */
    async removeVenueOwnerAccess(userId) {
        const res = await fetch(`${API_BASE}/venue-owners/${userId}`, { method: 'DELETE', headers: authHeaders() });
        return handle(res, 'Failed to remove venue owner access');
    },

    async updateVenueStatus(venueId, status) {
        const res = await fetch(`${API_BASE}/venues/${venueId}/status`, {
            method: 'PUT',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ status })
        });
        return handle(res, 'Failed to update venue status');
    },

    async deleteVenue(venueId) {
        const res = await fetch(`${API_BASE}/venues/${venueId}`, { method: 'DELETE', headers: authHeaders() });
        return handle(res, 'Failed to delete venue');
    },

    // ================== EVENTS ==================
    async getEvents(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/events?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch events');
    },

    async getEventById(eventId) {
        const res = await fetch(`${API_BASE}/events/${eventId}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch event');
    },

    async updateEventStatus(eventId, status) {
        const res = await fetch(`${API_BASE}/events/${eventId}/status`, {
            method: 'PUT',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ status })
        });
        return handle(res, 'Failed to update event status');
    },

    /** Lift a block; the server restores the status the event had before it. */
    async unblockEvent(eventId) {
        const res = await fetch(`${API_BASE}/events/${eventId}/unblock`, { method: 'POST', headers: authHeaders() });
        return handle(res, 'Failed to unblock event');
    },

    async deleteEvent(eventId) {
        const res = await fetch(`${API_BASE}/events/${eventId}`, { method: 'DELETE', headers: authHeaders() });
        return handle(res, 'Failed to delete event');
    },

    async toggleFeatured(eventId, isFeatured) {
        const res = await fetch(`${API_BASE}/events/${eventId}/featured`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ isFeatured })
        });
        return handle(res, 'Failed to update featured status');
    },

    // Get events pending admin approval (venue already approved)
    async getPendingEventApprovals(params = {}) {
        const query = new URLSearchParams(params).toString();
        // Use main API endpoint for pending events
        const res = await fetch(`${MAIN_API_BASE}/events/admin-pending?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch pending events');
    },

    // Admin approve/reject event
    async adminApproveEvent(eventId, adminId, status, rejectionReason) {
        const res = await fetch(`${MAIN_API_BASE}/events/${eventId}/admin-approve`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ adminId, status, rejectionReason })
        });
        return handle(res, 'Failed to approve event');
    },

    // ================== BRANDS ==================
    async getBrands(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/brands?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch brands');
    },

    async getBrandById(brandId) {
        const res = await fetch(`${API_BASE}/brands/${brandId}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch brand');
    },

    async updateBrandStatus(brandId, status) {
        const res = await fetch(`${API_BASE}/brands/${brandId}/status`, {
            method: 'PUT',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ status })
        });
        return handle(res, 'Failed to update brand status');
    },

    async deleteBrand(brandId) {
        const res = await fetch(`${API_BASE}/brands/${brandId}`, {
            method: 'DELETE',
            headers: authHeaders()
        });
        return handle(res, 'Failed to delete brand');
    },

    // ================== AUDIT TRAIL ==================
    async getAuditTrail(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/audit-trail?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch audit trail');
    },

    // ================== VENUE BOOKINGS ==================
    // Every booking across every venue: { bookings, counts, total, totalPages }.
    async getBookings(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/bookings?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch bookings');
    },

    // Who is owed money across every venue and event: { rows, totals }.
    async getPayoutQueue(kind = 'all') {
        const res = await fetch(`${API_BASE}/earnings/payout-queue?kind=${encodeURIComponent(kind)}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch payouts');
    },

    // ================== PER-LISTING SETTLEMENT ==================
    async getListingSettlement(kind, listingId) {
        const res = await fetch(`${API_BASE}/listings/${kind}/${listingId}/settlement`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch settlement');
    },

    async recordSettlement(kind, listingId, body) {
        const res = await fetch(`${API_BASE}/listings/${kind}/${listingId}/settlement/entries`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(body)
        });
        return handle(res, 'Failed to record settlement');
    },

    async reverseSettlement(kind, listingId, entryId, reason) {
        const res = await fetch(`${API_BASE}/listings/${kind}/${listingId}/settlement/entries/${entryId}/reversal`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ reason })
        });
        return handle(res, 'Failed to reverse settlement');
    },

    /** Everyone who organises events, with their events. */
    async getEventOrganisers(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${API_BASE}/event-organisers${query ? `?${query}` : ''}`, { headers: authHeaders() });
        return handle(res, 'Failed to load event organisers');
    },

    // ================== FIRA COMMISSION (from owners) ==================
    // The percentage of an organiser's / venue owner's share FIRA keeps when it
    // pays them. `percentage` null clears it (a listing goes back to its owner's
    // rate).

    /** A person's rate and how each of their listings stands. */
    async getOwnerCommission(userId) {
        const res = await fetch(`${API_BASE}/users/${userId}/commission`, { headers: authHeaders() });
        return handle(res, 'Failed to load the commission');
    },

    /** Set a person's rate. Answers { percentage, applied: [...], kept: [...] }. */
    async setOwnerCommission(userId, percentage) {
        const res = await fetch(`${API_BASE}/users/${userId}/commission`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ percentage })
        });
        return handle(res, 'Failed to save the commission');
    },

    /** Set one listing's rate. Answers the listing's settlement, like getListingSettlement. */
    async setListingCommission(kind, listingId, percentage) {
        const res = await fetch(`${API_BASE}/listings/${kind}/${listingId}/commission`, {
            method: 'PATCH',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ percentage })
        });
        return handle(res, 'Failed to save the commission');
    },

    // ================== DISCOUNT CODES ==================
    // ================== REFUNDS ==================
    // Every customer refund is raised as a pending request ("Refunds to be done");
    // refunds are paid manually and then recorded here.
    async getRefunds(params = {}) {
        const query = new URLSearchParams(params).toString();
        const res = await fetch(`${MAIN_API_BASE}/payments/refunds?${query}`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch refunds');
    },

    // action 'approve' records a refund already paid manually, under `reference`
    // (Razorpay refund ID or bank UTR); 'reject' needs `notes` as the reason.
    async processRefund(refundId, action, notes = '', reference = '') {
        const res = await fetch(`${MAIN_API_BASE}/payments/refunds/${refundId}/process`, {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action, notes, reference })
        });
        return handle(res, `Failed to ${action} refund`);
    },

    async getDiscountCodes() {
        const res = await fetch(`${MAIN_API_BASE}/discounts/admin/discount-codes`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch discount codes');
    },

    async getDiscountAnalytics(codeId) {
        const res = await fetch(`${MAIN_API_BASE}/discounts/admin/discount-codes/${codeId}/analytics`, { headers: authHeaders() });
        return handle(res, 'Failed to fetch discount analytics');
    },

    async activateDiscountCode(codeId) {
        const res = await fetch(`${MAIN_API_BASE}/discounts/admin/discount-codes/${codeId}/activate`, {
            method: 'PATCH',
            headers: authHeaders()
        });
        return handle(res, 'Failed to activate discount code');
    },

    async deactivateDiscountCode(codeId) {
        const res = await fetch(`${MAIN_API_BASE}/discounts/admin/discount-codes/${codeId}/deactivate`, {
            method: 'PATCH',
            headers: authHeaders()
        });
        return handle(res, 'Failed to deactivate discount code');
    },

    async deleteDiscountCode(codeId) {
        const res = await fetch(`${MAIN_API_BASE}/discounts/admin/discount-codes/${codeId}`, {
            method: 'DELETE',
            headers: authHeaders()
        });
        return handle(res, 'Failed to delete discount code');
    }
};

export default adminApi;

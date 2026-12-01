/**
 * IndexNow: tells Bing (and through it DuckDuckGo, Yahoo, Ecosia and ChatGPT
 * search), Yandex, Seznam and Naver that a public page changed, so new events
 * and venues show up in their results within hours instead of whenever the
 * crawler next comes round. Google does not take part; it reads sitemap.xml.
 *
 * The key is public by design: it is served at `${SITE_URL}/${KEY}.txt`
 * (client/public/<key>.txt) and the search engine checks that the file matches
 * before it trusts a submission. Changing the key means changing that file too.
 *
 * Disable with INDEXNOW_ENABLED=false (e.g. on staging, so test listings are
 * never announced). It is also off outside production.
 */

const Event = require('../models/Event');
const Venue = require('../models/Venue');
const BrandProfile = require('../models/BrandProfile');

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const KEY = process.env.INDEXNOW_KEY || '4adefaca7e44e3460bc54af2b155ccc4';
// The address the site is actually served from (the apex redirects to www).
// Submitted URLs must be on the same host as the key file.
const SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://www.letsfira.com').replace(/\/+$/, '');
// IndexNow accepts up to 10,000 URLs per request.
const MAX_URLS = 10000;

// Statuses a visitor can see. Mirrors eventService's PUBLICLY_VISIBLE_STATUSES.
const PUBLIC_EVENT_STATUSES = ['approved', 'upcoming', 'ongoing'];

function isEnabled() {
    if (process.env.INDEXNOW_ENABLED === 'false') return false;
    return process.env.NODE_ENV === 'production' || process.env.INDEXNOW_ENABLED === 'true';
}

/**
 * Public URLs whose page changed since `since`. Same visibility rules as the
 * sitemap, so we never announce a page that a crawler would get a noindex for.
 */
async function changedUrlsSince(since) {
    const [events, venues, brands] = await Promise.all([
        Event.find({
            updatedAt: { $gt: since },
            status: { $in: PUBLIC_EVENT_STATUSES },
            eventType: 'public',
            isActive: { $ne: false },
            isDeleted: { $ne: true },
        }).select('_id').lean(),
        Venue.find({
            updatedAt: { $gt: since },
            status: 'approved',
            isDeleted: { $ne: true },
        }).select('_id').lean(),
        BrandProfile.find({
            updatedAt: { $gt: since },
            status: 'approved',
            isActive: true,
        }).select('_id').lean(),
    ]);

    return [
        ...events.map(d => `${SITE_URL}/events/${d._id}`),
        ...venues.map(d => `${SITE_URL}/venues/${d._id}`),
        // /creators, not /brands - the URL the sitemap lists and the site links to.
        ...brands.map(d => `${SITE_URL}/creators/${d._id}`),
    ];
}

/** Submit a list of absolute URLs. Returns the HTTP status (or null if skipped). */
async function submitUrls(urls) {
    if (!urls.length) return null;

    const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
            host: new URL(SITE_URL).host,
            key: KEY,
            keyLocation: `${SITE_URL}/${KEY}.txt`,
            urlList: urls.slice(0, MAX_URLS),
        }),
        signal: AbortSignal.timeout(15000),
    });
    // 200 = accepted, 202 = accepted while the key is being verified.
    // 403 = key file not found / mismatched, 422 = URL not on this host.
    return res.status;
}

// Start an hour back on boot so changes made just before a deploy still go out.
let lastRun = new Date(Date.now() - 60 * 60 * 1000);

/** Scheduled job: announce everything that changed since the previous run. */
async function submitRecentChanges() {
    if (!isEnabled()) return;

    const startedAt = new Date();
    try {
        const urls = await changedUrlsSince(lastRun);
        if (!urls.length) {
            lastRun = startedAt;
            return;
        }

        const status = await submitUrls(urls);
        if (status === 200 || status === 202) {
            console.log(`🔎 IndexNow: submitted ${urls.length} URL(s) (HTTP ${status})`);
            lastRun = startedAt;
        } else {
            // Leave lastRun alone so the same changes are retried next run.
            console.error(`🔎 IndexNow: submission rejected (HTTP ${status}) for ${urls.length} URL(s)`);
        }
    } catch (err) {
        console.error('🔎 IndexNow: submission failed:', err.message);
    }
}

module.exports = { submitRecentChanges, submitUrls, changedUrlsSince, KEY, SITE_URL };

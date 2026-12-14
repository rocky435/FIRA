/**
 * One-time migration: adds Cloudinary delivery settings (WebP/AVIF, auto quality,
 * max 1600px) to every image link already saved, so the website and the app stop
 * downloading ~1 MB originals. Walks every collection and every field, so no
 * image field is missed. Safe to run more than once: links that already have
 * settings are skipped. ID documents are never touched.
 *
 * Run on the server with the production .env in place, after a backup:
 *   ./scripts/backup.sh
 *   node scripts/optimizeImageLinks.js            # report only
 *   node scripts/optimizeImageLinks.js --apply    # write the changes
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const { optimizedUrl } = require('../services/uploadService');

/** `value` with every image link rewritten; counts rewritten strings in hits.n. */
function rewrite(value, hits) {
    if (typeof value === 'string') {
        const next = optimizedUrl(value);
        if (next !== value) hits.n++;
        return next;
    }
    if (Array.isArray(value)) return value.map(v => rewrite(v, hits));
    // Plain sub-documents only: ObjectIds, Dates, Buffers are left as they are.
    if (value && value.constructor === Object) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, hits)]));
    }
    return value;
}

async function main() {
    const apply = process.argv.includes('--apply');
    await mongoose.connect(process.env.MONGODB_URI);
    const db = mongoose.connection.db;
    let total = 0;

    for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
        if (name.startsWith('system.')) continue;
        const ops = [];
        const fields = {};
        for await (const doc of db.collection(name).find({})) {
            const $set = {};
            for (const [key, value] of Object.entries(doc)) {
                if (key === '_id') continue;
                const hits = { n: 0 };
                const next = rewrite(value, hits);
                if (hits.n) {
                    $set[key] = next;
                    fields[key] = (fields[key] || 0) + hits.n;
                    total += hits.n;
                }
            }
            if (Object.keys($set).length) ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set } } });
        }
        if (!ops.length) continue;
        console.log(`${name}: ${ops.length} documents (${Object.entries(fields).map(([f, n]) => `${f} ${n}`).join(', ')})`);
        if (apply) await db.collection(name).bulkWrite(ops, { ordered: false });
    }

    console.log(`${apply ? 'Updated' : '[report only - run with --apply to write]'} ${total} image links`);
    await mongoose.disconnect();
}

if (require.main === module) {
    main().catch(err => {
        console.error(err.message || err);
        process.exit(1);
    });
}

module.exports = { rewrite };

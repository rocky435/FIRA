/**
 * Make an account the master admin (User.isMasterAdmin): admin access at the
 * top level, plus the Admin access page where it sees every admin account and
 * changes their level, deactivates them, or resets their password.
 *
 * Nothing about any other admin account is changed. If the email has no
 * account yet, one is created (MASTER_PASSWORD is then required).
 *
 * Usage (from the repo root, with server/.env pointing at the database):
 *   node server/scripts/makeMasterAdmin.js you@example.com             # preview
 *   node server/scripts/makeMasterAdmin.js you@example.com --apply     # do it
 *
 * For a new account, also set MASTER_PASSWORD (at least 8 characters), and
 * optionally --name "Your Name":
 *   MASTER_PASSWORD='...' node server/scripts/makeMasterAdmin.js you@example.com --name "Owner" --apply
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { withRole } = require('../utils/roleUtils');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const nameIdx = args.indexOf('--name');
const name = nameIdx >= 0 ? args[nameIdx + 1] : 'FIRA Master';
const email = (args.find((a, i) => !a.startsWith('--') && (nameIdx < 0 || i !== nameIdx + 1)) || '').trim().toLowerCase();

async function main() {
    if (!email || !email.includes('@')) {
        console.error('Usage: node server/scripts/makeMasterAdmin.js <email> [--name "Name"] [--apply]');
        process.exitCode = 1;
        return;
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const existing = await User.findOne({ email });

    if (existing) {
        const roles = withRole(existing.roles, existing.role, 'admin');
        console.log(`Account found: ${existing.name} <${existing.email}>`);
        console.log(`  roles:        ${JSON.stringify(existing.roles)} -> ${JSON.stringify(roles)}`);
        console.log(`  admin level:  ${existing.adminRole || '(none)'} -> super_admin`);
        console.log(`  master:       ${Boolean(existing.isMasterAdmin)} -> true`);
        if (existing.isBlocked) console.log('  blocked:      true -> false');
        if (!apply) return console.log('\nPreview only. Re-run with --apply to make the change.');

        await User.updateOne(
            { _id: existing._id },
            { $set: { roles, adminRole: 'super_admin', isMasterAdmin: true, isBlocked: false } }
        );
        console.log('\nDone. Sign in to the admin app with this account.');
    } else {
        const password = process.env.MASTER_PASSWORD || '';
        console.log(`No account for ${email}. A new admin account will be created: "${name}".`);
        if (password.length < 8) {
            console.error('Set MASTER_PASSWORD (at least 8 characters) to create it.');
            process.exitCode = 1;
            return;
        }
        if (!apply) return console.log('\nPreview only. Re-run with --apply to create it.');

        const hashed = await bcrypt.hash(password, await bcrypt.genSalt(10));
        await User.create({
            email,
            name,
            password: hashed,
            role: 'admin',
            roles: ['admin'],
            adminRole: 'super_admin',
            isMasterAdmin: true,
            emailVerified: true,
        });
        console.log('\nCreated. Sign in to the admin app with this email and MASTER_PASSWORD.');
    }

    const masters = await User.find({ isMasterAdmin: true }).select('name email').lean();
    console.log(`\nMaster accounts now: ${masters.map((m) => `${m.name} <${m.email}>`).join(', ')}`);
}

main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());

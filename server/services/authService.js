const User = require('../models/User');
const OTP = require('../models/OTP');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const emailService = require('./emailService');
const passwordValidator = require('../utils/passwordValidator');
const bankDetailsValidator = require('../utils/bankDetailsValidator');
const { withRole } = require('../utils/roleUtils');
const crypto = require('crypto');

// Codes are 4 digits (10,000 possibilities), so each code gets only 3 guesses;
// with at most 6 codes per email a day (otpPerEmailLimiter) and a 10-minute
// expiry, that caps an attacker at 18 guesses a day against one account.
const MAX_OTP_ATTEMPTS = 3;

/**
 * Spend one guess on an OTP record, atomically, before the code is compared.
 * The attempt counter used to be read, compared and then saved, so parallel
 * requests each got a guess while the counter still read 0. Returns the record
 * with its updated count, or null once its guesses are used up.
 */
async function takeOtpAttempt(otpRecord) {
    return OTP.findOneAndUpdate(
        { _id: otpRecord._id, attempts: { $lt: MAX_OTP_ATTEMPTS } },
        { $inc: { attempts: 1 } },
        { new: true }
    );
}

// Single source of truth for session token minting. Login, OTP verify, the
// venue-owner upgrade and the new /refresh endpoint all route through here so
// the expiry (and the claims) can never drift apart between call sites.
// `tv` is the account's tokenVersion: bumping it (password change or reset)
// invalidates every token issued before - see middleware/auth.js.
function issueToken(user) {
    return jwt.sign(
        { userId: user._id, role: user.role, tv: user.tokenVersion || 0 },
        process.env.JWT_SECRET,
        { expiresIn: '7d' }
    );
}

const authService = {
    issueToken,

    /**
     * Generate a random 4-digit OTP (0000-9999) from a cryptographic source.
     * The old 4-digit code came from Math.random, which made it predictable;
     * a crypto source plus the 3-guess limit above is what keeps 4 digits safe.
     */
    generateOTP() {
        return crypto.randomInt(0, 10000).toString().padStart(4, '0');
    },

    /**
     * Mint a fresh 7-day token for an already-authenticated user (sliding
     * expiry). The caller's token has already been verified by the auth
     * middleware, so this just restarts the 7-day clock while the user stays
     * active - without this, every session hits a hard 7-day cliff and the user
     * gets logged out mid-use with no way to stay signed in.
     */
    async refreshSession({ userId }) {
        const user = await User.findById(userId).select('-password');
        if (!user) {
            throw new Error('Account not found. Please sign in again.');
        }
        return {
            token: issueToken(user),
            user: {
                _id: user._id,
                email: user.email,
                name: user.name,
                role: user.role,
                roles: user.roles,
                emailVerified: user.emailVerified,
                isVerified: user.isVerified,
                verificationBadge: user.verificationBadge
            }
        };
    },

    /**
     * Register new user and send OTP
     */
    async register({ email, password, name, role = 'user', city = null, businessName = null, businessPhone = null, govIdType = null, govIdNumber = null, govIdDocument = null, bankDetails = null, signupDevice = null }) {
        // Reject spam payloads in the display name.
        //
        // A bot registered 48 accounts with names like
        // "🎁Dene Hemen! 5K Lira Bonusunu Yakala! https://bit.ly/... 🎁" - the
        // name field was being used to smuggle advertising links into anything
        // that renders a user's name. Blocking the payload also stops the
        // signup, so no OTP email is sent, which is what got the mail domain
        // blocked by Zoho in the first place.
        const cleanName = (name || '').trim();
        if (cleanName.length < 2) {
            throw new Error('Please enter your name.');
        }
        if (cleanName.length > 60) {
            throw new Error('That name is too long.');
        }
        if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|ly|xyz|ru|top|link|click)\b/i.test(cleanName)) {
            throw new Error('Your name cannot contain a website address.');
        }

        // Validate password strength
        const passwordCheck = passwordValidator.validate(password);
        if (!passwordCheck.isValid) {
            throw new Error(passwordCheck.errors.join('. '));
        }

        // Check if user exists
        const existingUser = await User.findOne({ email });
        if (existingUser) {
            if (existingUser.emailVerified) {
                throw new Error('User already exists with this email');
            } else {
                // User registered but not verified, allow resending OTP
                // Delete old user and OTP to start fresh
                await User.deleteOne({ email });
                await OTP.deleteMany({ email });
            }
        }

        // Hash password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // Prepare user data
        const userData = {
            email,
            password: hashedPassword,
            name,
            role,
            city,
            emailVerified: false
        };
        // The app's FCM token, if it sent one: held until the email is verified.
        if (signupDevice && signupDevice.token) userData.signupDevice = signupDevice;

        // Add venue owner specific fields
        if (role === 'venue_owner') {
            userData.businessName = businessName;
            userData.businessPhone = businessPhone;
            userData.govIdType = govIdType;
            userData.govIdNumber = govIdNumber;
            userData.govIdDocument = govIdDocument;
            // Waits in the admin's ID checks before any venue can be approved.
            if (govIdNumber || govIdDocument) userData.govIdStatus = 'pending';
            // Trust boundary: reject malformed bank details before persisting to
            // User.bankDetails, so payouts can't be broken later by bad data.
            if (bankDetails && Object.values(bankDetails).some(v => v)) {
                const check = bankDetailsValidator.validate(bankDetails);
                if (!check.isValid) {
                    throw new Error(check.error);
                }
                userData.bankDetails = bankDetails;
            }
        }

        // Create user (not verified yet)
        const user = await User.create(userData);

        // Generate OTP
        const otpCode = this.generateOTP();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Save OTP to MongoDB (works across all cluster workers)
        await OTP.create({
            email,
            code: otpCode,
            type: 'email_verification',
            expiresAt,
            attempts: 0,
            lastSentAt: new Date()
        });

        // Send OTP email
        try {
            await emailService.sendOTPEmail(email, otpCode, name);
        } catch (error) {
            // If email fails, delete the user and OTP
            await User.deleteOne({ email });
            await OTP.deleteMany({ email });
            throw new Error('Failed to send verification email. Please try again.');
        }

        return {
            success: true,
            message: 'Registration successful! Please check your email for the verification code.',
            email: email
        };
    },

    /**
     * Verify OTP and activate user account
     */
    async verifyOTP({ email, code }) {
        // Find OTP record. Scope to email_verification so a password-reset code
        // can never be used to verify an email address (and vice versa).
        const otpRecord = await OTP.findOne({
            email,
            type: 'email_verification',
            verified: false
        }).sort({ createdAt: -1 });

        if (!otpRecord) {
            throw new Error('No verification code found. Please request a new one.');
        }

        // Check if expired
        if (otpRecord.isExpired()) {
            await OTP.deleteOne({ _id: otpRecord._id });
            throw new Error('Verification code has expired. Please request a new one.');
        }

        // Spend a guess first, then compare (see takeOtpAttempt).
        const attempt = await takeOtpAttempt(otpRecord);
        if (!attempt) {
            await OTP.deleteOne({ _id: otpRecord._id });
            throw new Error('Too many failed attempts. Please request a new verification code.');
        }

        // Verify code
        if (otpRecord.code !== String(code)) {
            const remainingAttempts = MAX_OTP_ATTEMPTS - attempt.attempts;
            throw new Error(`Invalid verification code. ${remainingAttempts} attempts remaining.`);
        }

        // Find user
        const user = await User.findOne({ email }).select('+signupDevice');
        if (!user) {
            throw new Error('User not found. Please register again.');
        }

        // The app install that signed up, handed back so the route can link it
        // now that the email is proven. Cleared either way.
        const signupDevice = user.signupDevice && user.signupDevice.token
            ? { token: user.signupDevice.token, platform: user.signupDevice.platform, deviceId: user.signupDevice.deviceId, appVersion: user.signupDevice.appVersion }
            : null;

        // Update user as verified
        user.emailVerified = true;
        user.emailVerifiedAt = new Date();
        user.signupDevice = null;
        await user.save();

        // Mark OTP as verified and delete
        await OTP.deleteOne({ _id: otpRecord._id });

        // Send welcome email (non-blocking)
        emailService.sendWelcomeEmail(email, user.name, user.role).catch(err => {
            console.error('Failed to send welcome email:', err);
        });

        // Generate token
        const token = issueToken(user);

        return {
            user: {
                _id: user._id,
                email: user.email,
                name: user.name,
                role: user.role,
                roles: user.roles,
                emailVerified: user.emailVerified
            },
            token,
            message: 'Email verified successfully! Welcome to FIRA!',
            // For the route only (routes/auth.js strips it from the response).
            signupDevice
        };
    },

    /**
     * Resend OTP with cooldown check
     */
    async resendOTP({ email }) {
        // Check if user exists
        const user = await User.findOne({ email });
        if (!user) {
            throw new Error('No account found with this email.');
        }

        if (user.emailVerified) {
            throw new Error('Email is already verified. Please login.');
        }

        // Find existing OTP (email verification only - a pending password reset
        // must not block or be clobbered by a verification resend)
        const existingOTP = await OTP.findOne({
            email,
            type: 'email_verification',
            verified: false
        }).sort({ createdAt: -1 });

        // Check cooldown
        if (existingOTP && !existingOTP.canResend()) {
            const remainingSeconds = existingOTP.getRemainingCooldown();
            throw new Error(`Please wait ${remainingSeconds} seconds before requesting a new code.`);
        }

        // Generate new OTP
        const otpCode = this.generateOTP();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Delete old verification OTPs for this email
        await OTP.deleteMany({ email, type: 'email_verification' });

        // Create new OTP in MongoDB
        await OTP.create({
            email,
            code: otpCode,
            type: 'email_verification',
            expiresAt,
            attempts: 0,
            lastSentAt: new Date()
        });

        // Send OTP email
        await emailService.sendOTPEmail(email, otpCode, user.name);

        return {
            success: true,
            message: 'Verification code sent! Please check your email.',
            cooldownSeconds: 90
        };
    },

    /**
     * Login user
     */
    async login({ email, password }) {
        // Find user
        const user = await User.findOne({ email });
        if (!user) {
            throw new Error('Invalid credentials');
        }

        // Check password FIRST. Checking emailVerified before the password would
        // let anyone probe which emails are registered-but-unverified.
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            throw new Error('Invalid credentials');
        }

        // A blocked account must not get a session. Checked after the password
        // so it doesn't reveal which emails exist.
        if (user.isBlocked) {
            throw new Error('This account has been suspended. Please contact support.');
        }

        // Check if email is verified
        if (!user.emailVerified) {
            throw new Error('EMAIL_NOT_VERIFIED');
        }

        // Generate token
        const token = issueToken(user);

        // For the master's admin access page. A failed write must not fail the login.
        User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } }).catch(() => {});

        return {
            user: {
                _id: user._id,
                email: user.email,
                name: user.name,
                role: user.role,
                roles: user.roles,
                emailVerified: user.emailVerified,
                isVerified: user.isVerified,
                verificationBadge: user.verificationBadge
            },
            token
        };
    },

    /**
     * Upgrade an already-signed-in user to also be a venue owner (Flow 7,
     * "become a host" model). This is a role ADDITION, not a new account: the
     * same identity keeps its `user` role and gains `venue_owner` in `roles[]`,
     * which is the source of truth the auth middleware authorizes against.
     */
    async becomeVenueOwner({ userId, businessName, businessPhone, govIdType, govIdNumber, govIdDocument, bankDetails }) {
        if (!businessName || !businessPhone) {
            throw new Error('Business name and phone are required to become a venue owner.');
        }

        const user = await User.findById(userId);
        if (!user) {
            throw new Error('Account not found. Please sign in again.');
        }

        // Idempotent grant: add venue_owner once, seeding from roles[] (source
        // of truth) or the legacy scalar for un-migrated accounts.
        user.roles = withRole(user.roles, user.role, 'venue_owner');

        // Only overwrite a field when a value was supplied, so a partial
        // re-submit never wipes previously saved KYC / bank details.
        if (businessName) user.businessName = businessName;
        if (businessPhone) user.businessPhone = businessPhone;
        const idChanged = (govIdType && govIdType !== user.govIdType)
            || (govIdNumber && govIdNumber !== user.govIdNumber)
            || (govIdDocument && govIdDocument !== user.govIdDocument);
        if (govIdType) user.govIdType = govIdType;
        if (govIdNumber) user.govIdNumber = govIdNumber;
        if (govIdDocument) user.govIdDocument = govIdDocument;
        // A new or changed ID is reviewed again, however it was marked before.
        if (idChanged) {
            user.govIdStatus = 'pending';
            user.govIdVerified = false;
            user.govIdRejectionReason = null;
        }
        // Onboarding sets payout details only on an account that has none. Changing
        // existing ones goes through the payout-account routes, which need the
        // password - otherwise this was a way to redirect earnings without it.
        const hasPayoutDetails = (user.bankAccounts || []).length > 0 || !!user.bankDetails?.accountNumber;
        if (bankDetails && !hasPayoutDetails) {
            user.bankDetails = {
                accountName: bankDetails.accountName ?? user.bankDetails?.accountName ?? null,
                accountNumber: bankDetails.accountNumber ?? user.bankDetails?.accountNumber ?? null,
                ifscCode: bankDetails.ifscCode ?? user.bankDetails?.ifscCode ?? null,
                bankName: bankDetails.bankName ?? user.bankDetails?.bankName ?? null,
            };
        }

        await user.save();

        // Re-issue the token so it stays consistent with the account. Access is
        // resolved from the DB on every request (see middleware/auth.js), so a
        // fresh token is not required for authorization - it just avoids a stale
        // claim for anything that later reads the token directly.
        const token = issueToken(user);

        return {
            user: {
                _id: user._id,
                email: user.email,
                name: user.name,
                role: user.role,
                roles: user.roles,
                emailVerified: user.emailVerified,
                isVerified: user.isVerified,
                verificationBadge: user.verificationBadge
            },
            token,
            message: 'You are now a venue owner!'
        };
    },

    /**
     * Get user from token
     */
    async getUserFromToken(token) {
        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            const user = await User.findById(decoded.userId).select('-password');
            return user;
        } catch (error) {
            throw new Error('Invalid token');
        }
    },

    /**
     * Forgot Password - Send OTP to reset password
     */
    async forgotPassword({ email }) {
        // Find user
        const user = await User.findOne({ email });
        if (!user) {
            // Don't reveal if user exists for security
            return {
                success: true,
                message: 'If an account exists with this email, a reset code will be sent.'
            };
        }

        // Check if there's an existing reset OTP with cooldown
        const existingOTP = await OTP.findOne({
            email,
            type: 'password_reset',
            verified: false
        }).sort({ createdAt: -1 });

        if (existingOTP && !existingOTP.canResend()) {
            const remainingSeconds = existingOTP.getRemainingCooldown();
            throw new Error(`Please wait ${remainingSeconds} seconds before requesting a new code.`);
        }

        // Generate OTP
        const otpCode = this.generateOTP();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Delete old password reset OTPs for this email
        await OTP.deleteMany({ email, type: 'password_reset' });

        // Create new OTP
        await OTP.create({
            email,
            code: otpCode,
            type: 'password_reset',
            expiresAt,
            attempts: 0,
            lastSentAt: new Date()
        });

        // Send password reset email
        try {
            await emailService.sendPasswordResetEmail(email, otpCode, user.name);
        } catch (error) {
            console.error('Failed to send password reset email:', error);
            throw new Error('Failed to send reset email. Please try again.');
        }

        return {
            success: true,
            message: 'Password reset code sent! Please check your email.',
            email: email
        };
    },

    /**
     * Verify Reset OTP
     */
    async verifyResetOTP({ email, code }) {
        // Find OTP record
        const otpRecord = await OTP.findOne({
            email,
            type: 'password_reset',
            verified: false
        }).sort({ createdAt: -1 });

        if (!otpRecord) {
            throw new Error('No reset code found. Please request a new one.');
        }

        // Check if expired
        if (otpRecord.isExpired()) {
            await OTP.deleteOne({ _id: otpRecord._id });
            throw new Error('Reset code has expired. Please request a new one.');
        }

        // Spend a guess first, then compare (see takeOtpAttempt).
        const attempt = await takeOtpAttempt(otpRecord);
        if (!attempt) {
            await OTP.deleteOne({ _id: otpRecord._id });
            throw new Error('Too many failed attempts. Please request a new reset code.');
        }

        // Verify code
        if (otpRecord.code !== String(code)) {
            const remainingAttempts = MAX_OTP_ATTEMPTS - attempt.attempts;
            throw new Error(`Invalid reset code. ${remainingAttempts} attempts remaining.`);
        }

        // Mark as verified (but not deleted yet - used for reset)
        otpRecord.verified = true;
        await otpRecord.save();

        // Return a temporary token for password reset
        const resetToken = jwt.sign(
            { email, purpose: 'password_reset' },
            process.env.JWT_SECRET,
            { expiresIn: '15m' }
        );

        return {
            success: true,
            message: 'Code verified! You can now reset your password.',
            resetToken
        };
    },

    /**
     * Reset Password with verified OTP token
     */
    /**
     * Change the password of an already-signed-in user.
     *
     * Distinct from resetPassword: there is no emailed token here, so the
     * current password is what proves the person at the keyboard is the account
     * owner and not someone who walked up to an unlocked laptop.
     */
    async changePassword({ userId, currentPassword, newPassword }) {
        if (!currentPassword || !newPassword) {
            throw new Error('Current and new password are both required.');
        }

        const user = await User.findById(userId);
        if (!user) {
            throw new Error('User not found.');
        }

        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) {
            throw new Error('Your current password is incorrect.');
        }

        if (currentPassword === newPassword) {
            throw new Error('Your new password must be different from your current one.');
        }

        const passwordCheck = passwordValidator.validate(newPassword);
        if (!passwordCheck.isValid) {
            throw new Error(passwordCheck.errors.join('. '));
        }

        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(newPassword, salt);
        // Sign out every other session - if the password changed because the
        // account was compromised, the attacker's token must stop working. The
        // caller gets a fresh token so this device stays signed in.
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();

        // Tell the owner their password moved - this is the signal that
        // surfaces an account takeover. Non-blocking.
        emailService.sendPasswordChangedEmail(user.email, user.name).catch(err => {
            console.error('Failed to send password changed email:', err.message);
        });

        return { success: true, message: 'Password changed successfully.', token: issueToken(user) };
    },

    async resetPassword({ resetToken, newPassword }) {
        // Verify reset token
        let decoded;
        try {
            decoded = jwt.verify(resetToken, process.env.JWT_SECRET);
            if (decoded.purpose !== 'password_reset') {
                throw new Error('Invalid reset token');
            }
        } catch (error) {
            throw new Error('Invalid or expired reset token. Please request a new reset code.');
        }

        const email = decoded.email;

        // Validate password strength
        const passwordCheck = passwordValidator.validate(newPassword);
        if (!passwordCheck.isValid) {
            throw new Error(passwordCheck.errors.join('. '));
        }

        // One reset per verified code: consume the verified OTP record, atomically.
        // The reset token used to work any number of times for its 15 minutes.
        const consumed = await OTP.findOneAndDelete({ email, type: 'password_reset', verified: true });
        if (!consumed) {
            throw new Error('Invalid or expired reset token. Please request a new reset code.');
        }

        // Find user
        const user = await User.findOne({ email });
        if (!user) {
            throw new Error('User not found.');
        }

        // Hash new password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        // Update password, and sign out every existing session (tokenVersion).
        user.password = hashedPassword;
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();

        // Delete any remaining reset OTPs
        await OTP.deleteMany({ email, type: 'password_reset' });

        // Send confirmation email (non-blocking)
        emailService.sendPasswordChangedEmail(email, user.name).catch(err => {
            console.error('Failed to send password changed email:', err);
        });

        return {
            success: true,
            message: 'Password reset successfully! You can now login with your new password.'
        };
    }
};

module.exports = authService;


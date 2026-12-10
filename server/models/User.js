const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  password: {
    type: String,
    required: true
  },
  name: {
    type: String,
    required: true,
    required: true,
    trim: true
  },
  description: {
    type: String,
    default: null,
    maxLength: 500
  },
  avatar: {
    type: String,
    default: null
  },
  phone: {
    type: String,
    default: null
  },
  city: {
    type: String,
    trim: true,
    default: null
  },
  /**
   * Canonical slug of `city`. Derived by the hook below - see Venue.address.citySlug
   * for why the display name is not the thing we match on.
   */
  citySlug: {
    type: String,
    default: null
  },
  role: {
    type: String,
    enum: ['user', 'venue_owner', 'admin'],
    default: 'user'
  },
  roles: {
    type: [String],
    enum: ['user', 'venue_owner', 'admin'],
    default: ['user']
  },
  adminRole: {
    type: String,
    enum: ['super_admin', 'admin', 'moderator'],
    default: null
  },
  /**
   * The master account: the owner's own login, above every other admin. It
   * carries adminRole 'super_admin' so every existing permission check treats it
   * as the top level; this flag adds what only the owner may do - see and change
   * the other admin accounts' levels, deactivate them, reset their passwords.
   * Set only by server/scripts/makeMasterAdmin.js; no API route writes it, and
   * no admin can block, delete, or change the level of a master account.
   */
  isMasterAdmin: {
    type: Boolean,
    default: false
  },
  // When this account last signed in (authService.login). Shown to the master
  // on the admin access page; null for accounts that have not signed in since
  // it was added.
  lastLoginAt: {
    type: Date,
    default: null
  },
  /**
   * FIRA's commission on this person's events and venues, as a percentage of
   * the owner's share, taken out of what FIRA pays them. Set by an admin; null
   * means none has been set (0%). New listings copy it when they are created
   * (Event/Venue.commissionPercentage). Admin-only: never sent to the owner or
   * the website.
   */
  commissionPercentage: {
    type: Number,
    default: null,
    min: 0,
    max: 100,
    // Left out of every normal read (/auth/me returns the whole user), so the
    // owner's own profile can never carry it. Admin reads ask for it by name.
    select: false
  },
  /**
   * The app install that signed up (its FCM token, sent as `player_id`), held
   * here until the email code is entered - only then is it linked as one of
   * the user's devices (routes/auth.js verify-otp). Linking at signup would
   * let someone who signs up with another person's email receive that
   * person's notifications once they verify it. Cleared on verification.
   */
  signupDevice: {
    type: {
      token: { type: String },
      platform: { type: String },
      deviceId: { type: String },
      appVersion: { type: String }
    },
    default: null,
    select: false
  },
  isVerified: {
    type: Boolean,
    default: false
  },
  emailVerified: {
    type: Boolean,
    default: false
  },
  emailVerifiedAt: {
    type: Date,
    default: null
  },
  verificationBadge: {
    type: String,
    enum: ['none', 'brand', 'band', 'organizer'],
    default: 'none'
  },
  socialLinks: {
    instagram: { type: String, default: null },
    twitter: { type: String, default: null },
    facebook: { type: String, default: null },
    website: { type: String, default: null }
  },
  followers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  following: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  followingBrands: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'BrandProfile'
  }],
  /**
   * Saved payout accounts. One is flagged `isDefault`, which is what a venue or
   * event pre-selects at creation time; the organiser can pick a different one
   * there without changing this default.
   */
  bankAccounts: [{
    accountName: { type: String, required: true },
    accountNumber: { type: String, required: true },
    ifscCode: { type: String, required: true },
    bankName: { type: String, required: true },
    isDefault: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
  }],
  /**
   * The default account, mirrored here on every change to `bankAccounts`.
   *
   * Deliberately kept rather than migrated away: payouts (paymentService),
   * earnings breakdowns (earningsService), admin reads and registration all read
   * this shape today. Mirroring the default means multi-account support does not
   * require rewriting any payout-critical code path - those keep resolving a
   * single account exactly as before, and get the default unless a listing names
   * a specific one.
   */
  bankDetails: {
    accountName: { type: String, default: null },
    accountNumber: { type: String, default: null },
    ifscCode: { type: String, default: null },
    bankName: { type: String, default: null }
  },
  // Brand/Profile Fields
  coverPhoto: {
    type: String,
    default: null
  },
  ownerName: {
    type: String,
    trim: true,
    default: null
  },
  address: {
    type: String,
    default: null
  },
  location: {
    type: {
      type: String,
      enum: ['Point'],
      default: 'Point'
    },
    coordinates: {
      type: [Number],
      default: [0, 0] // [longitude, latitude]
    }
  },
  isActive: {
    type: Boolean,
    default: true
  },
  isBlocked: {
    type: Boolean,
    default: false
  },
  // Bumped on password change/reset. Tokens carry the version they were issued
  // at (`tv`); the auth middleware refuses any older one, which signs out every
  // existing session. Tokens issued before this field existed read as 0.
  tokenVersion: {
    type: Number,
    default: 0
  },
  // Government ID fields (for venue owners)
  govIdType: {
    type: String,
    enum: ['aadhar', 'pan', 'driving_license', 'passport', 'voter_id'],
    default: null
  },
  govIdNumber: {
    type: String,
    default: null
  },
  govIdDocument: {
    type: String,  // URL to uploaded document
    default: null
  },
  govIdVerified: {
    type: Boolean,
    default: false
  },
  // Admin review of the ID above (services/identityService.js). A venue cannot
  // be approved until its owner's is 'verified'. govIdVerified mirrors it.
  govIdStatus: {
    type: String,
    enum: ['none', 'pending', 'verified', 'rejected'],
    default: 'none'
  },
  govIdRejectionReason: { type: String, default: null },
  govIdReviewedAt: { type: Date, default: null },
  govIdReviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // PAN of an event organiser, reviewed the same way. Event earnings cannot be
  // recorded as paid out until it is 'verified'.
  panNumber: { type: String, default: null },
  panDocument: { type: String, default: null },  // URL in the private gov-ids folder
  panStatus: {
    type: String,
    enum: ['none', 'pending', 'verified', 'rejected'],
    default: 'none'
  },
  panRejectionReason: { type: String, default: null },
  panReviewedAt: { type: Date, default: null },
  panReviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // Business details (for venue owners)
  businessName: {
    type: String,
    trim: true,
    default: null
  },
  businessPhone: {
    type: String,
    default: null
  }
}, {
  timestamps: true
});

// Index for faster queries
userSchema.index({ location: '2dsphere' });
userSchema.index({ verificationBadge: 1 });
userSchema.index({ isVerified: 1 });
userSchema.index({ followingBrands: 1 });

// Derives citySlug from city on every write path (signup, profile edit, admin).
require('../utils/citySlugHook').attachCitySlug(userSchema);

// Bank account and government ID numbers are encrypted in the database and
// decrypted on read (utils/fieldEncryption.js).
require('../utils/fieldEncryption').encryptFields(userSchema, [
  'bankAccounts.accountNumber',
  'bankDetails.accountNumber',
  'govIdNumber',
  'panNumber',
]);

module.exports = mongoose.model('User', userSchema);

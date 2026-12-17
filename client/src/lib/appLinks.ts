/**
 * App-link verification files: what lets letsfira.com links open in the FIRA app.
 *
 * Android fetches /.well-known/assetlinks.json and iOS fetches
 * /.well-known/apple-app-site-association (no extension). Both must answer
 * 200 with Content-Type application/json and no redirect.
 *
 * ponytail: these are served by route handlers under /app-links/* plus a
 * rewrite in next.config.ts, not as files in public/.well-known. Amplify drops
 * dot-folders from public/ when it deploys, so the static files 404'd in
 * production even though they worked locally.
 */

export const ANDROID_PACKAGE = 'com.app.firaapp';

/**
 * SHA-256 of every certificate that may sign an installed build. Play-installed
 * apps are signed with the Play App Signing key (Play Console > Setup > App
 * integrity), not the upload key. List from the app team's handover, Dec 2026.
 */
export const ANDROID_SHA256_FINGERPRINTS = [
  // Play App Signing (classic)
  '1F:16:E1:7B:2C:AA:04:A7:5B:6F:20:E3:4A:FD:C2:42:82:D4:C9:C4:85:B1:0D:20:FD:43:A4:C7:20:CD:24:65',
  // Play App Signing (post-quantum)
  '3D:8F:A6:28:DF:C3:A3:8B:6D:B3:B9:CF:51:71:DD:1E:1B:E8:FB:DE:CA:F6:57:CD:53:F2:66:71:F3:23:8C:77',
  // Upload / release keystore (sideloaded release builds)
  'EB:F3:85:16:5B:BE:EB:5C:C8:04:1D:84:BE:6E:4D:37:60:31:F8:A5:F2:8C:68:6D:63:EA:68:05:E1:81:2D:DC',
  // Debug keystore
  '8E:8A:77:64:65:70:AD:7D:BB:53:88:F1:6A:5D:2C:D7:8E:A2:6D:E5:BA:95:16:5A:AF:58:09:FB:5C:57:92:B3',
];

/** Apple Team ID + bundle id. */
export const IOS_APP_ID = '93L6J7LQUN.com.app.firaapp';

/** Website paths the iOS app claims. Android's are set by the app's intent filters. */
export const APP_LINK_PATHS = [
  '/events/*',
  '/venues/*',
  '/dashboard/bookings/*',
  '/dashboard',
  '/dashboard/tickets',
  '/venue-portal/bookings',
  '/venue-portal/bookings/*',
];

export const assetLinks = [
  {
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: ANDROID_PACKAGE,
      sha256_cert_fingerprints: ANDROID_SHA256_FINGERPRINTS,
    },
  },
];

export const appleAppSiteAssociation = {
  applinks: {
    apps: [],
    details: [
      {
        // `paths` is read by iOS 12 and older, `components` by iOS 13+.
        appID: IOS_APP_ID,
        appIDs: [IOS_APP_ID],
        paths: APP_LINK_PATHS,
        components: APP_LINK_PATHS.map(p => ({ '/': p })),
      },
    ],
  },
};

export function appLinkJsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      // Short cache so a changed fingerprint or app id takes effect quickly.
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

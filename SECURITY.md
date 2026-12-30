# DukanPulse Security Notes

## Architecture and trust boundary

DukanPulse is a static browser app. The project overview, file layout, setup,
and roadmap are documented in [README.md](./README.md). When
`window.DUKANPULSE_FIREBASE_CONFIG` contains a valid Firebase web config and
the app is online on HTTP(S), it uses Firebase Authentication and Cloud
Firestore, configured for the project’s `asia-south1` deployment. Missing or
invalid configuration, offline access, and `file://` previews use the
localStorage adapter.

Firebase web configuration is public, but keep `services/firebase-config.js`
listed in `.gitignore` as required by the project. Never put a client secret or
other credential in HTML, JavaScript, or browser storage.

The local demo Gmail picker accepts an entered Gmail address without verifying
mailbox ownership. In Firebase mode, Google Sign-In provides a Firebase UID and
stall membership is stored in Firestore. Client-side role guards are UX checks,
not an authorization boundary: configure and test Firestore Security Rules
before using real stall or financial data. In particular, rules must restrict
stall writes, item/sales/capital data, and loan reviews to authorized members
and owners; never rely on the JavaScript `OWNER_ONLY` checks alone. The
six-digit stall PIN is a join convenience, not an authentication factor. The
optional four-digit Owner passcode digest is not production authentication.
Wastage logs are stall-scoped records in `expenses`; their `actorRole` field is
audit metadata, not a replacement for membership checks in Firestore rules.

Local fallback uses these localStorage keys:

- `dukanpulse-auth-v1`: current role, stall, and Gmail badge session.
- `dukanpulse-stalls-v1`: stall profile, join PIN, owner email, and optional
  passcode digest.
- `dukanpulse-session-v1`: catalog, stock, sales, and connection state.
- `dukanpulse-capital-v1`: Khata, drawer, expense, loan tracker, and owner
  application data, keyed by stall ID.
- `loanRequests`: loan applications keyed by stall ID.
- `dukanpulse-language`: selected interface language.

Browser storage is origin-scoped, user-editable, not synchronized, and has
browser-dependent quotas. Quota exhaustion, clearing site data, or switching
browser profiles can lose data. Current UI guards and input bounds are not a
server security boundary.

## Hardening and deployment

`_headers` provides a static-host header configuration for hosts that support
the Netlify/Cloudflare Pages `_headers` format. It is not applied to `file://`
pages or by arbitrary static servers; verify response headers after deployment.
The Content Security Policy permits the local app, Firebase SDK/auth/Firestore,
Google GIS, and Google Fonts origins required by the app. Inline scripts and
event handlers are not allowed; inline styles remain permitted for the app's
dynamic visual state.

Firebase mode uses the `stalls`, `stallMembers`, `items`, `salesLogs`,
`khataEntries`, `expenses`, and `loanRequests` Firestore collections. The app
loads the pinned Firebase Web SDK modules from `gstatic.com`; deploy the matching
Firebase and Google endpoints in the Content Security Policy. There is no
package manager manifest or lockfile.

Before production use, define Firestore Security Rules that enforce the full
authorization policy, validate writes, and limit access to each stall. Review
how the shared join PIN is distributed and rotate it if exposed. The static app
does not provide server-side rate limiting or trusted loan decisions. Add
`127.0.0.1`, `localhost`, and the production `.vercel.app` domain to Firebase
Authentication’s authorized domains as appropriate, then run a live smoke test
before deployment.

## Git history secret response

No Git repository/history is present in this workspace, so no history scan or
rewrite was performed. If a credential is ever found, revoke/rotate it with its
provider first. From a Git repository, PowerShell can search reachable history
for common token patterns:

```powershell
$pattern = 'AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]+|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|client_secret'
git rev-list --all | ForEach-Object { git grep -n -I -E $pattern $_ }
```

To purge a leaked file from all commits after rotating its credentials, install
`git-filter-repo`, then run:

```powershell
git filter-repo --path .env --path-glob '.env.*' --invert-paths --force
$pattern = 'AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]+|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|client_secret'
git rev-list --all | ForEach-Object { git grep -n -I -E $pattern $_ }
git push --force --all
git push --force --tags
```

For a leaked value embedded in other files, place exact old-value replacements
in a protected `secret-replacements.txt` file using
`literal:THE_EXPOSED_SECRET==>***REMOVED***` lines,
then run `git filter-repo --replace-text .\secret-replacements.txt --force`,
repeat the history scan, and force-push all branches and tags. Coordinate the
rewrite with collaborators and require fresh clones; never rely on history
rewriting instead of revoking the exposed credential.

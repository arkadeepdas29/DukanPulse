# DukanPulse

Editorial stall operations and working-capital workspace built by **Team HackVerse**, designed to keep rush-hour counter flows fast while connecting daily logs to a `capital/` finance module.

## Current Baseline (Completed)
- **Role-Based Entry & PIN Flow:** Owner and Vendor onboarding with 6-digit Stall Join PIN support.
- **Firebase Integration (`dukanpulse`):** Google Sign-In (`services/api.js` with timeout/COOP fallback handling) and Cloud Firestore (`asia-south1`) persistence, with local fallback support.
- **Multilingual UI:** Language switching across English (`EN`), Hindi (`HI`), and Bengali (`BN`) with XSS-safe DOM rendering.
- **Editorial Workspace & `capital/` Module:** Stall tracking UI (`index.html`, `script.js`, `style.css`) paired with working-capital views and loan-request/review flows (`capital/finance.html`, `capital/capital.js`).
- **Wastage Tagging:** Stall-scoped spoilage, unsold, damaged, and other loss logs persist through Firestore or the local fallback and reduce net profit.
- **CSV Export:** Export support via `capital/export.js`.

## Project Structure
- `index.html`, `script.js`, `style.css` — Main stall workspace and role entry UI.
- `services/api.js` — Auth, timeout/fallback wrappers, and data persistence layer.
- `services/firebase-config.js` — Local Firebase web config (keep ignored in Git).
- `capital/` — Working-capital workflow, finance view, and CSV export (`export.js`).

## Local Setup
1. Serve the project over HTTP (for example, VS Code Live Server at `http://127.0.0.1:5500/index.html`).
2. Ensure `services/firebase-config.js` defines `window.DUKANPULSE_FIREBASE_CONFIG` for your Firebase project.
3. Add `127.0.0.1` and `localhost` under Firebase Authentication → Settings → Authorized domains.

## Remaining Roadmap
- **Next Phases:** Combo/split-bill shortcuts, Z-Report & audit logs, supplier reorder lists, and role-scoped Firestore Security Rules.
- **Deployment:** Add the production `.vercel.app` domain to Firebase Authorized domains and run a final live smoke test.

## Security Note
Do not commit real Firebase credentials or local secrets. Keep `services/firebase-config.js` listed in `.gitignore`.

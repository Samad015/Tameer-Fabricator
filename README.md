# Tameer Fabricators

MERN rolling-shutter marketplace. The frontend follows the supplied warm ivory, taupe and charcoal reference across customer and workshop routes.

## Project layout

- `frontend/src/app/` — route composition and global providers; `main.jsx` remains the Vite entry.
- `frontend/src/features/` — catalog, quotes, dealer directory, workshop and account flows. Put feature-specific components and data together here.
- `frontend/src/components/layout/`, `shared/` and `styles/` — navigation and footer, reusable browser helpers and global styles.
- `backend/server.js` — startup and shutdown. `backend/src/app.js` composes middleware and routers; `src/routes/`, `controllers/`, `models/`, `config/`, `middleware/` and `utils/` contain their implementations.
- `backend/test/` — API regression tests. Each application keeps its own package manifest, lockfile, environment example and Dockerfile. Compose and Vercel configuration live at the root.
- `docs/design-review/` — design references and previews. `docs/archive/` — historical prototype instructions; use this README for current setup.

## Refactoring map

1. `frontend/src/styles/index.css`, `Navbar.jsx`, `Hero.jsx` and `ThemeContext.jsx`: shared material palette, serif headings, responsive navigation, shutter illustration and consistent theme. Existing customer/dealer screens inherit the palette. The screenshot is the design reference; no dark theme toggle is exposed.
2. `App.jsx`: preserve deep links on refresh, scroll to homepage anchors and provide a not-found page.
3. `backend/src/routes/authRoutes.js`, `controllers/authController.js`, `middleware/verifyToken.js`: one active auth implementation, validated credentials, cryptographic hashed verification codes, separate reset-code purpose, HttpOnly cookies and password-reset session invalidation. The legacy duplicate route implementations no longer expose alternate behavior.
4. `backend/src/middleware/security.js`, `server.js`, `models/User.js`, `models/Lead.js`: bounded request bodies and queries, operator rejection, allowed origins, request limiting, schema constraints, public dealer projections, active-subscription filtering, lead persistence and consistent error responses. General callbacks are valid without a dealer; dealer-specific inquiries validate the workshop on the server.
5. `frontend/src/lib/location.js`, `backend/src/routes/locationRoutes.js`: explicit GPS consent, timeouts, actionable fallback, provider-side address lookup, bounded cache, serialized requests and normalized metadata. Manual entry always works.
6. Dockerfiles, nginx and Compose: separate app containers, private MongoDB service, persistent volume, authenticated database, health checks and frontend SPA/API proxy.

## Run locally

Use Node 22+, MongoDB and the committed lockfiles.

```sh
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
npm ci --prefix backend
npm ci --prefix frontend
```

Set `MONGO_URI` and `JWT_SECRET` in `backend/.env`. Generate a JWT secret using `openssl rand -hex 32`. Backend environment loading uses the backend working directory:

```sh
cd backend
npm run dev
```

In a separate terminal, run `npm run dev --prefix frontend`. Open http://localhost:5173. Vite proxies `/api` to port 5001. Use the same origin for frontend and API; cookies use SameSite=Lax. Existing localStorage JWTs are discarded and users must log in again.

Set `EMAIL_USER` and configure either complete SMTP settings (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`) or `BREVO_API_KEY`. Complete SMTP settings take precedence when both providers are configured. An incomplete SMTP setup uses Brevo when an API key is available. OTP registration returns a delivery error if email cannot be sent. Verification codes are never printed or returned except in `NODE_ENV=test` responses. Email verification does not falsely mark a phone as verified.

## Docker

```sh
cp .env.example .env
# Fill MONGO_PASSWORD and JWT_SECRET with separate URL-safe random values.
docker compose up --build -d
```

Open http://localhost:8080. MongoDB and the backend have no published host ports. Compose defaults to development mode for local HTTP cookie testing. Production requires `NODE_ENV=production`, the exact HTTPS origin in `CORS_ORIGINS`, real email credentials, TLS termination in front of nginx, database backups and monitoring. Secure cookies require HTTPS.

For TLS termination in front of nginx, set `TRUSTED_TLS_PROXY_CIDR` to the edge proxy's address or a dedicated CIDR as nginx sees it. Configure the TLS proxy to overwrite `X-Forwarded-For` with the verified client address before it forwards a request. Leave the variable blank for direct local traffic. Express accepts nginx's forwarded address only from the exact Compose frontend address. If the default network conflicts with an existing network, set `DOCKER_INTERNAL_SUBNET` and a matching `DOCKER_FRONTEND_IP` together.

Docker has not been executed in the authoring environment because the Docker CLI is unavailable. Validate on the deployment host with `docker compose config`, `docker compose up --build`, `docker compose ps` and an end-to-end inquiry before release. Image tags should be pinned to approved digests by the deployment pipeline.

## Location provider

GPS city lookup defaults to OpenStreetMap Nominatim with rounded coordinates. Set `GEOCODER_URL` to use another compatible provider. Optional address suggestions require `VITE_GEOCODER_AUTOCOMPLETE_URL` pointing to a provider that explicitly supports autocomplete; this is a build-time setting.

The public Nominatim service prohibits autocomplete and requires application identification, caching and at most one request per second: https://operations.osmfoundation.org/policies/nominatim/ . Select a provider suitable for production traffic and comply with its terms. Do not send private street-address text to the public endpoint. OpenStreetMap attribution must remain visible wherever its results or maps are displayed.

## Workshop trial and Razorpay

Verified dealers pay ₹1 once through Razorpay to start the workshop membership trial. The server sets the amount and links the checkout to the dealer's account. A matching captured payment unlocks workshop setup and records the payment ID, amount and timestamp. Trial membership currently has no scheduled expiry or automatic renewal.

1. Set `RAZORPAY_MODE=test`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` and `RAZORPAY_RETURN_ORIGIN` in an HTTPS staging environment with a separate database. Use the frontend HTTPS origin with no path for the return origin. Use the matching test keys and keep secret values in the deployment environment.
2. In Razorpay Test Mode, add the backend HTTPS URL ending in `/api/payment/razorpay/webhook` and subscribe to `payment_link.paid`. Use the same webhook secret in the Razorpay dashboard and on the backend.
3. As a test dealer, verify that a pending or abandoned checkout leaves workshop setup locked. Complete a ₹1 test payment and verify that it unlocks the workshop and records one payment for that account. Confirm a repeated event leaves the receipt and activation date unchanged.
4. Configure the production webhook in Razorpay Live Mode and set the matching live backend values with `RAZORPAY_MODE=live` and the production frontend origin. Keep test and live accounts and databases separate.

[Razorpay Payment Links](https://razorpay.com/docs/payments/payment-links/) · [Razorpay webhooks](https://razorpay.com/docs/webhooks/validate-test/)

### Recovering payments and handling reversals

Set the Razorpay webhook to receive `payment_link.paid`, `refund.processed` and the `payment.dispute.*` events documented by Razorpay. The backend keeps completed partial refunds and dispute outcomes in its payment event records. A full refund or a lost dispute reverses the corresponding workshop entitlement. Partial refunds and open, won or closed disputes leave access unchanged. A separate valid membership continues to grant access. Support can review the payment and any reversal in Razorpay using the saved payment ID. Avoid posting payment IDs, receipt details or customer data in public tickets.

The backend periodically rechecks stale pending checkouts. The same bounded recovery pass is available through `node backend/scripts/reconcile-payments.js` using the backend environment. Use a scheduled job if the web service can sleep. Monitor the `membership.reconciliation` counters for `paid`, `overdue` and `failed` to spot provider delivery problems. The recovery pass only reads existing Razorpay links and does not start new payments.

## Validation

```sh
npm test --prefix backend
npm run build --prefix frontend
```

The security regression suite uses temporary HTTP listeners and mocked database methods; it does not claim MongoDB integration coverage. It verifies operator injection, origin rejection, the verified-account OTP bypass, expired JWTs, blocked unverified payments, private-field serialization, invalid dealer IDs, callback persistence, invalid location coordinates, API 404s and the provider fallback.

## Quote delivery and recovery

The API saves each inquiry and its notification jobs together in MongoDB. The backend sends one email to the site inbox for a general inquiry. A workshop inquiry goes to the workshop and the separate site inbox, with a single notification when both addresses match. Set `LEAD_INBOX_EMAIL` if the site inbox differs from `EMAIL_USER`.

An operator with backend database access can run these commands from the repository root. Inside the backend container, use `scripts/lead-delivery.js` in place of `backend/scripts/lead-delivery.js`.

```sh
node backend/scripts/lead-delivery.js list
node backend/scripts/lead-delivery.js list <before-id>
node backend/scripts/lead-delivery.js show <lead-id>
node backend/scripts/lead-delivery.js retry <lead-id>
```

`list` shows general inquiries and failed notifications, newest first. An empty result means no matching inquiries. `show` includes customer contact details for private follow-up. `retry` requeues failed deliveries and can queue a general inquiry saved before delivery tracking. For older inquiries, check whether the email already reached the inbox before requeuing it. Keep inquiry details out of public tickets and shared logs.

On rollout, verify a synthetic general inquiry and a workshop inquiry reach the configured test inboxes. Monitor `lead_delivery_failed` and `lead_delivery_poll_failed` in the backend logs. If the worker stops after the email provider accepts a message, recovery can send that email again. The original inquiry remains a single stored record.

## Release dependencies and limits

- Existing memberships with a recorded expiry are active until that date. Grandfathered memberships and accounts with a recorded captured launch payment retain access. Dealers who only started the earlier free-access flow must complete the paid trial.
- Pre-change pending OTPs must be reissued because codes are now hashed. Password resets invalidate older session versions; ordinary logout clears the browser cookie.
- Rate limiting and geocoder cache are process-local. Use a shared store or gateway limits before running multiple backend replicas. The supplied deployment targets one backend replica.
- Lead and dealer listings are capped at 100. Add pagination before larger datasets need it.
- Browser visual QA could not complete because the browser tool returned a session ownership error. Check mobile/desktop pages and contrast before release. No live MongoDB, email delivery, payment or container deployment was verified in this environment.

## Gemini website assistant

The floating “Chat with us” button opens a React chat panel. Set `GEMINI_API_KEY` in `backend/.env` (or the backend host's secret environment settings) and restart the backend. Never put this key in a `VITE_` variable or the frontend. `GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`; override it with a function-calling model available to your Google project. Docker Compose reads these settings from the root `.env`.

The backend calls Gemini's `generateContent` API with server-executed functions, bounded history, request timeouts and per-IP limits. Messages and the limited conversation context are sent to Google only when a visitor sends a message. Conversations are kept in React memory, not saved to MongoDB. The shared price calculator works without an AI key. Both on-page calculators and chat use `backend/src/chat/calculator.js` through `/api/chat/estimate` and tool calls respectively.

RAG currently uses local lexical retrieval over curated public site excerpts in `backend/src/chat/knowledge.js`, including Hindi search terms. This is a small reviewed knowledge base, not a vector database, automatic PDF ingestion, web browsing or a live metal-price feed. Update it when approved product or business facts change. No warranty, delivery promise or precise manufacturing weight is invented. Numerical quotations use existing indicative factors and charges; local rates come only from public listed dealers, falling back explicitly to ₹95/kg when unavailable. State searches show matching workshops rather than claiming a state-wide commodity rate.

Inquiry drafts transfer to the existing contact form after the customer clicks “Review inquiry in contact form”. Name and phone stay in that form; the chatbot cannot submit leads, send messages, take payments or access private accounts. The customer must review and submit the inquiry themselves.

Validation: `npm test --prefix backend` includes deterministic calculator, retrieval, directory fallback, inquiry draft, request-validation and mocked Gemini tool-loop coverage. A live provider response requires your configured key and model access. Set Google project quotas/budgets and shared gateway limits before scaling beyond a single backend process.

Gemini integration reference: https://ai.google.dev/api/generate-content

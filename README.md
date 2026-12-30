# Mobile Template

A production-ready React Native mobile template for consuming FastAPI backends. Built with Expo, TypeScript, TanStack Query, and Expo Router.

## Overview

This template provides a complete mobile application scaffold with:
- File-based navigation (Expo Router)
- Type-safe API client with Bearer token authentication
- TanStack Query for server state management
- Auto-generated types from OpenAPI spec
- Pluggable authentication (mock, Ory, Auth0, Keycloak, Cognito)
- Seeded mock data factories for standalone development
- Biome linting and TypeScript strict mode

## Prerequisites

- **Node.js** 24.x (matches this project's `package.json` engine)
- **npm** >= 9
- **Expo Go** app on your phone (for physical device testing), OR
- **iOS Simulator** (macOS only, requires Xcode), OR
- **Android Emulator** (requires Android Studio)

## Getting Started

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   # Edit .env with your settings
   ```

3. **Start the development server:**
   ```bash
   npx expo start
   ```

4. **Open the app:**
   - Scan the QR code with Expo Go (physical device)
   - Press `i` for iOS simulator
   - Press `a` for Android emulator

## Project Structure

```
app/                        # Expo Router file-based routes
├── _layout.tsx             # Root layout (providers, auth redirect)
├── index.tsx               # Entry redirect
├── (auth)/                 # Unauthenticated routes
│   ├── _layout.tsx
│   └── login.tsx
├── (tabs)/                 # Main tab navigation
│   ├── _layout.tsx         # Tab bar configuration
│   ├── index.tsx           # Dashboard
│   ├── items.tsx           # Items list
│   └── settings.tsx        # Settings
└── items/                  # Item routes
    ├── [id].tsx            # Item detail
    └── create.tsx          # Create item
src/
├── api/                    # API layer
│   ├── generated/types.ts  # Auto-generated from OpenAPI
│   ├── client.ts           # Fetch wrapper with auth
│   ├── items.ts            # Item CRUD functions
│   └── types.ts            # Type aliases
├── auth/                   # Auth provider abstraction
├── components/ui/          # Shared UI components
├── hooks/                  # TanStack Query hooks
├── lib/theme.ts            # Design tokens (colors, spacing, etc.)
└── mocks/                  # Faker.js data factories
```

## Development

### Running the App

```bash
npx expo start             # Start dev server (QR code)
npx expo start --ios       # Open in iOS simulator
npx expo start --android   # Open in Android emulator
```

Hot reload is enabled by default. Save a file and changes appear instantly.

### Debugging

- Shake device or press `m` in terminal to open dev menu
- Use React DevTools for component inspection
- Console logs appear in the terminal running Expo

## API Integration

### Connecting to Backend

Set the API URL in `.env`:
```bash
EXPO_PUBLIC_API_URL=http://localhost:8000
EXPO_PUBLIC_USE_MOCKS=false
```

Copier and `.env.example` default `EXPO_PUBLIC_USE_MOCKS` to `true`. Only the exact value `true` selects the in-memory `mockItemsApi` for items and dashboard statistics. Set it to `false` and configure `EXPO_PUBLIC_API_URL` to use a running backend. An unset flag also selects the real API.

The `fetchApi` wrapper in `src/api/client.ts` handles:
- Provider-specific SecureStore credentials and Bearer authentication
- Base URL configuration
- Error handling

`usersApi.disableMe()` sends `POST /users/me/disable` without an organization
selection or request body. `EXPO_PUBLIC_USE_MOCKS=true` selects its in-memory
mock, which succeeds by default and can return a deterministic sole-owner 409
in tests. With mocks disabled, the app calls the backend. A 409 explains that
the account is the only enabled owner of an enabled organization and gives the
user the backend's suggested next step. Ory gateway responses omit backend
details, so this endpoint maps Ory's 409 to that same fixed explanation.

Settings asks for confirmation before disabling the account. On success, the
app signs out only the session that started the request; the root auth observer
clears private query data and redirects to login. The auth provider must expose
`isSessionCurrent()`, a synchronous check that remains valid after the screen
that started a request unmounts. Providers added to this template must bind it
to the live session so a late response cannot sign out a replacement session.
If a request fails without confirming its outcome, the app keeps the session,
does not retry automatically, and tells the user to check account status or
contact an administrator before trying again.

### Type Generation

Generate TypeScript types from the backend OpenAPI spec:

```bash
npm run generate:types
```

This reads from `../specs/openapi.json` (exported by the FastAPI backend) and generates types in `src/api/generated/types.ts`.

## Authentication

Authentication uses a pluggable provider pattern:

| Provider | Use Case |
|----------|----------|
| `mock` | Development (auto-logged-in) |
| `ory` | Ory (open source, self-hosted) — native API flow |
| `auth0` | Auth0 (commercial SaaS) — planned |
| `keycloak` | Keycloak (open source) — planned |
| `cognito` | AWS Cognito — planned |

Configure via `EXPO_PUBLIC_AUTH_PROVIDER` in `.env`.

> **Note:** only `mock` and `ory` are implemented. `auth0`, `keycloak`, and
> `cognito` are declared choices that resolve to an "unconfigured" provider
> (`status: 'unconfigured'`): selecting one renders a full-screen error at the
> `app/index.tsx` entry gate. There is no silent fallback to mock and no thrown
> exception (see `src/auth/providers/index.ts` and ARCHITECTURE.md's Known gaps).

### Ory

The `ory` provider uses Ory Kratos **native (API) flows**: the login screen's
email + password are submitted to a native login flow, and the returned session
token is stored in `expo-secure-store` and validated on launch via
`toSession` with the `X-Session-Token` header. Install the pinned SDK with:

```bash
npm install --save-exact @ory/client-fetch@1.22.66
```

Set these values in `.env`:

```bash
EXPO_PUBLIC_AUTH_PROVIDER=ory
EXPO_PUBLIC_USE_MOCKS=false
EXPO_PUBLIC_ORY_SDK_URL=https://kratos.example.test
EXPO_PUBLIC_API_URL=https://gateway.example.test
```

Both bases must be explicit HTTPS URLs without credentials, query strings or
fragments. Keep `EXPO_PUBLIC_ORY_SDK_URL` pointed at Kratos and
`EXPO_PUBLIC_API_URL` pointed at the trusted application gateway. Kratos
requests use the SDK's native flow endpoints and `X-Session-Token`; protected
application requests send one opaque `Authorization: Bearer` token to the
gateway. The gateway must validate that token by calling Kratos `whoami`. The
app does not share browser cookies, follow flow-provided action URLs, interpret
JWT contents or embed credentials.

Gateway `401` responses trigger one coalesced Kratos `whoami` revalidation and
are returned to the caller without replaying the operation. Only a confirmed
Kratos `401` or explicit inactive session ends the local session. A service
`403` remains an authorization denial; network and server errors keep the
stored session for retry. Socket.IO does not receive Ory session tokens because
its WebSocket host is separate from the trusted API gateway. The Ory SDK must
resolve to exactly `1.22.66`; a missing or incomplete runtime export reports:
`Ory SDK (@ory/client-fetch) is not installed correctly. Run: npm install --save-exact @ory/client-fetch@1.22.66`.
If `EXPO_PUBLIC_ORY_SDK_URL` is missing, the provider reports
`EXPO_PUBLIC_ORY_SDK_URL environment variable is required for Ory authentication`.

The pinned Kratos baseline classifies a disabled identity from its `401` error
body fields `error.message` (`identity is disabled`) and `error.reason`
(`This account was disabled.`); it has no UI message ID. The app shows
`Your account is disabled. Contact your administrator.`. Ordinary invalid
credentials show `Invalid email or password`. Restore and
logout warnings stay in provider memory and appear in the login form after the
root route returns to `/`; successful logout remains silent. No raw SDK errors,
response bodies, headers or credentials are shown.

Ory reports fixed, application-owned messages for the other outcomes:

- Missing credentials: `Email and password are required`.
- Sign-in network or server failure: `Sign-in is temporarily unavailable. Please try again.`
- Invalid login response: `Unable to sign in. Please try again.`
- Token storage failure: `Unable to save your session on this device. Please try again.`
- Invalid SDK URL: `EXPO_PUBLIC_ORY_SDK_URL must be a trusted HTTPS base URL.`
- Session access denied: `Access to your session was denied. Contact your administrator.`
- Session verification outage: `Unable to verify your session right now. Please try again.`
- Invalid session response: `Unable to verify your session. Please try again.`
- SecureStore read failure: `Unable to read your saved session. Please try again.`
- Confirmed session expiry or revocation: `Your session has ended. Please sign in again.`
- Failed cleanup of an expired session: `Your session has ended, but the saved session could not be removed from this device.`
- Gateway `401`: `Authentication was rejected.`. Gateway `403`: `You do not have permission to perform this action.`
- Gateway network or `5xx`: `The service is temporarily unavailable. Please try again.`
- Other gateway failures: `The request could not be completed.`
- Untrusted gateway target or redirect: `The request was blocked for your security.`
- Invalid gateway URL: `EXPO_PUBLIC_API_URL must be a trusted HTTPS base URL.`
- Unconfirmed revocation with local cleanup: `Signed out on this device. Your session may still be active on the server.`
- Confirmed revocation with failed local cleanup: `Your session was revoked, but the saved session could not be removed from this device.`
- Unconfirmed revocation and failed local cleanup: `Sign-out is incomplete. Your session may still be active on the server and saved on this device.`
- No stored token and failed local cleanup: `The saved session could not be removed from this device.`

Cold-start `401` or explicit inactivity stays silent when local cleanup succeeds.
A `403`, outage or malformed response preserves the stored token. Provider
warnings remain visible after navigation until another login submission,
successful login or provider reset clears them.

### Shared native-session integration gate

`scripts/test-ory-session.mjs` is an external gate for a disposable generated
Ory project and a dedicated Android emulator. It stages
`tests/native/ory-session.tsx` only in that project, runs TypeScript, builds and
installs a release app, then invokes the supplied fixture driver. Native code is
built only for the ABI the device reports. The driver
owns test identities, masked credential entry, server controls, exact UI text
checks and redacted gateway/`whoami` evidence. Neither harness file is copied
into ordinary Copier output.

Provide these non-secret gate inputs in the process environment:

```bash
ORY_GATE_PROJECT=/absolute/path/to/generated-project
ORY_GATE_DEVICE_SERIAL=emulator-5556
ORY_GATE_DRIVER=/absolute/path/to/ory-gate-driver
EXPO_PUBLIC_ORY_SDK_URL=https://kratos.example.test
EXPO_PUBLIC_API_URL=https://gateway.example.test
ORY_GATE_EXPECTED_IDENTITY_ID=identity-from-test-fixture
ORY_GATE_PROTECTED_PATH=/protected/resource
ORY_GATE_DENIED_PATH=/protected/denied-resource
node scripts/test-ory-session.mjs
```

The staged route is `app/ory-session-test.tsx`. The host opens it with
`adb shell am start` as
`<scheme>:///ory-session-test?step=<step>&run=<id>`, where `<scheme>` is
`expo.scheme` and the target package is `expo.android.package` from the generated
`app.json`. The route writes one `ORY_GATE_PHASE:<phase> run=<id>` line to
logcat (tag `ReactNativeJS`). A phase passes only when its own marker appears:

The generated `package.json` declaration must be exactly `1.22.66`; the
installed SDK manifest may report `1.22.66` or the published spelling
`v1.22.66`, which the summary preserves. Phases run in this order. For a
relaunch, the host force-stops the app, clears logcat, and starts the phase URL
in one VIEW intent. It returns to `/` after that run's marker appears. Warm
phases open the staged route directly; a phase without a driver action makes no
driver call.

- `disabled`: action `disabled`, step `disabled`, marker `disabled_rejected`
- `invited`: action `invited`, step `session`, marker `authorized_after_denial`
- `invited_restore`: relaunch, step `session`, marker `authorized_after_denial`
- `outage`: action `outage`, relaunch, step `restore_blocked`, marker `restore_blocked`
- `recover`: action `recover`, relaunch, step `session`, marker `authorized_after_denial`
- `expire`: action `expire`, step `rejected`, marker `session_ended`
- `expire_restore`: relaunch, step `signed_out`, marker `signed_out`
- `revoke`: action `revoke`, step `rejected`, marker `session_ended`
- `revoke_restore`: relaunch, step `signed_out`, marker `signed_out`
- `logout_failure`: action `logout-failure`, step `signed_in`, marker `signed_in`
- `logout_failure_result`: step `logout_unconfirmed`, marker `logout_unconfirmed`
- `logout`: action `logout`, step `hold_token`, marker `token_held`
- `logout_result`: step `old_token`, marker `old_token_rejected`
- `logout_restore`: relaunch, step `signed_out`, marker `signed_out`

The `old_token` step keeps the signed-out token in test memory only and requires
both Kratos `whoami` and the protected gateway route to reject it with `401`.

Any other marker (`request_failed`, `identity_mismatch`, `unexpected_state`,
`unknown_step`) fails the gate, as does no marker within 60 seconds
(`ORY_GATE_MARKER_TIMEOUT_MS`).

The host invokes the driver as
`driver --device <serial> --action <action> --stage <prepare|verify>`. `prepare`
runs before the host opens the route: set up the server state and enter
credentials. `verify` runs after the host has returned the app to `/`: check the
visible text. Each call must exit zero and emit exactly one
`ORY_GATE_DRIVER_PASS action=<action> stage=<stage>` line. What each action must
do:

- `disabled`: in `prepare`, submit the disabled identity on the login screen and
  leave the error showing. In `verify`, check the disabled-account text on login
  and that nothing was stored.
- `invited`: in `prepare`, sign in as the activated invitee and check that the
  earlier error is gone. In `verify`, check that no authentication warning shows.
- `outage`: in `prepare`, make Kratos `whoami` fail transiently while the app is
  still signed in; the host then relaunches it. In `verify`, check the
  verification-unavailable text on login.
- `recover`: in `prepare`, restore `whoami`; the host then relaunches the app. In
  `verify`, check that the session returned without credential entry and without
  a stale warning.
- `expire`, `revoke`: in `prepare`, sign in if needed, then end the server
  session and leave the app running and signed in.
- `logout-failure`: in `prepare`, sign in and make remote logout fail. In
  `verify`, press Sign Out in Settings and check the warning on login.
- `logout`: in `prepare`, restore the server, revoke the session left by
  `logout-failure` and sign in again. In `verify`, press Sign Out in Settings and
  check that login shows no warning.

The gate reports bounded pass/fail markers only. Keep passwords and session tokens inside the
driver's masked UI and server-control paths; never put them in arguments, build
environment, bundles, logs or artifacts.

Once the generated project is accepted, the gate ends with one summary line, on
success and on failure:

```text
ORY_GATE_SUMMARY result=<pass|fail> sdk=<installed SDK version> template=<_commit|unknown> phases=<name>:<pass|fail|not_run>,...
```

The driver, or the gate that runs this script, owns destroying the disposable
identities, sessions and server data, and recording the server versions (Kratos
and gateway) beside that line. The script cannot observe either one.

The driver must verify disabled login and empty storage, invited-user login,
force-stop restore, a protected success, a `403` followed by another protected
success, outage retention and recovery, expiry and revocation cleanup, warning
visibility after Settings unmount, and successful server logout with rejection
of the old token. Correlated redacted proxy evidence must show bearer validation
through Kratos `whoami` and no raw session token forwarded upstream. The live
shared-gateway scenario is separate from ordinary Jest; it requires the gateway
integration environment.

Tokens are stored securely using `expo-secure-store` (device keychain/keystore).

## Testing

```bash
npm test                   # Run all tests
```

Tests use Jest with the `jest-expo` preset. Mock data is generated with Faker.js using `seed(12345)` for reproducibility.

**Note:** MSW is not used in this template because React Native does not support service workers. Instead, mock at the API client level.

## Linting & Type Checking

```bash
npm run lint               # Biome lint check
npm run lint:fix           # Auto-fix lint issues
npm run typecheck          # TypeScript strict check
```

Zero violations policy: all checks must pass with zero errors.

## Template Generation

This template uses [Copier](https://copier.readthedocs.io/) for project generation:

```bash
copier copy gh:mattwwarren/mobile-template --vcs-ref copier ./my-mobile-app --trust
```

Install Git and Copier 9.0 or newer first. Copier prompts for the project name
and the remaining template options. `--trust` lets this template run its
post-copy Python setup, which installs npm dependencies and initializes a Git
repository in the generated app.

For local template development, templatize the runnable source and copy its
output into a fresh destination:

```bash
bash scripts/templatize.sh
copier copy .templatized ./my-mobile-app --trust
```

Template variables:
- `project_name` - Human-readable name
- `project_slug` - Package name (hyphens)
- `bundle_id` - App store identifier
- `auth_enabled` / `auth_provider` - Authentication setup
- `enable_eas` - Enable EAS build profiles and OTA updates (default: on)
- `use_mocks` - Include mock data (sets `EXPO_PUBLIC_USE_MOCKS`, read by `src/config.ts` to switch `src/api/items.ts` between `mockItemsApi` and the real, `fetchApi`-backed implementation)

## Shipping & OTA Updates

> This section applies only when the project was generated with `enable_eas=true` (the default).
> With `enable_eas=false`, there is no `eas.json`, no `expo-updates` dependency or plugin, and no `runtimeVersion`.

Builds and over-the-air (OTA) updates go through [EAS](https://docs.expo.dev/eas/). `eas.json` defines
three build profiles. Each profile is tied to an update channel of the same name:

- `development` - standard internal-distribution build for development, channel `development`
- `preview` - internal-distribution build for testers, channel `preview`
- `production` - store build, channel `production`

A build only receives updates published to its own channel:

```bash
eas build --profile preview        # Build a preview binary on the preview channel
eas update --channel preview       # Publish a JS-only OTA update to preview builds
```

`app.json` sets `runtimeVersion` to `{ "policy": "fingerprint" }`. EAS computes the runtime
version from a fingerprint of the project's native layer, and an OTA update is delivered only to builds
with the same fingerprint. Changing native code, such as adding a native module or config plugin or
bumping the Expo SDK, changes the fingerprint. After a change like that, make a new build with
`eas build`; `eas update` alone cannot ship it.

One-time setup: run `eas init` to link the project to your Expo account, which writes the EAS project
ID into the app config. Then run `eas update:configure` to set `updates.url`. The template does not do
this for you because it has no EAS credentials.

## Customization

### Adding a Screen

1. Create a new file in `app/` (file-based routing):
   ```
   app/(tabs)/profile.tsx      # New tab
   app/items/edit/[id].tsx      # New nested route
   ```
2. Add tab entry in `app/(tabs)/_layout.tsx` if adding a tab

### Modifying the Theme

Edit `src/lib/theme.ts` to change colors, spacing, font sizes, and border radii. All components reference these constants.

### Adding a Provider

1. Create provider in `src/auth/providers/`
2. Return it from its case in `createAuthProvider` (`src/auth/providers/index.ts`)
3. Set `EXPO_PUBLIC_AUTH_PROVIDER` in `.env`

## License

This is free and unencumbered software released into the public domain. See [UNLICENSE](../UNLICENSE) for details.

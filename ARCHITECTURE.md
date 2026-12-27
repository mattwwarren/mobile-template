# Architecture

This document describes how the mobile template is put together. It mirrors
the section structure of `react-template/ARCHITECTURE.md` — the mobile app
is a trimmed, native sibling of that template, consuming the same
fastapi-template backend, and this doc focuses on where mobile follows the
web conventions and where it deliberately diverges.

Stack (version authority is `package.json` — at time of writing Expo SDK
57, React Native 0.86, React 19): Expo Router (file-based routing, entry
`expo-router/entry`),
TanStack Query 5, react-hook-form + zod, `expo-secure-store` for tokens,
socket.io-client, plain `StyleSheet.create()` styling with design tokens
from `src/lib/theme.ts`, Biome for lint/format, Jest (`jest-expo`) +
Testing Library RN.

## The template model: runnable-first

Same convention as the other templates: `main` is a **directly runnable
Expo app**; `scripts/templatize.sh` converts it to a Copier template
(`.jinja` renames + name/slug substitution + `__PROJECT_NAME__` placeholders
resolved by `_tasks.py`). On a green push to `main`, `publish-template.yml`
runs source CI and the `validate-template.yml` generation matrix, then pushes
the checked output to the `copier` branch. `validate-template.yml` also runs
directly on pull requests and weekly for drift checks.

Copier variables: identity (`project_name`/`project_slug`), `bundle_id`,
`api_url`, `auth_enabled` → `auth_provider`
(none/mock/ory/auth0/keycloak/cognito), `use_mocks`, `enable_eas`.

> **Known gaps:** Only `mock` and `ory` are implemented.
> `auth0`/`keycloak`/`cognito` are declared choices whose factory cases
> resolve to an explicit `status: 'unconfigured'` provider
> (`src/auth/providers/index.ts`) — selecting one renders a full-screen
> error at the `app/index.tsx` entry gate rather than silently falling back
> to mock or throwing an uncaught exception.

## Routing and auth gating (`app/`)

Expo Router file-based tree:

```
app/_layout.tsx     SafeAreaProvider > QueryClientProvider > AuthProvider
                    > SocketProvider > Stack
app/index.tsx       entry redirect: spinner while auth loads, then
                    → /(tabs) if authenticated, else /(auth)/login
app/(auth)/         login stack (headers off, gestures disabled)
app/(tabs)/         Dashboard / Items / Settings tab navigator
app/items/[id].tsx  item detail;  app/items/create.tsx  create form
```

Auth gating is **redirect-at-entry**: `app/index.tsx` is the only guard.
`(tabs)/_layout.tsx` does not re-check auth — there is no per-group guard
layer the way the web template wraps routes in `<ProtectedRoute>`. Login
`router.replace`s into `/(tabs)`; when the session ends, the root observer in
`app/_layout.tsx` clears the stack and replaces to `/(auth)/login`. It cannot go
through `/`, which `app/(tabs)/index.tsx` also claims.

## Layering (`src/`)

```
app/ screens
    │
    ▼
hooks/        TanStack Query hooks (useItems.ts: itemKeys factory,
    │         CRUD mutations invalidating lists + dashboard stats)
    ▼
api/          itemsApi — thin typed wrappers per resource
    │
    ▼
fetchApi()    src/api/client.ts — SecureStore token → Authorization:
    │         Bearer header, ApiError, 204 handling
    ▼
FastAPI backend
```

Deliberate divergences from react-template's otherwise-identical
`api/client.ts` skeleton:

- **Token auth, not cookies.** Native has no cookie jar; the token lives in
  `expo-secure-store` (never AsyncStorage — it's unencrypted) and is sent
  as a Bearer header. There is no refresh flow — the token persists until
  logout clears it.
- **No org-switcher / `X-Selected-Org` header** — the multi-tenant org
  concept is not ported to mobile.
- Domain surface is a single reference resource (`Item` + dashboard stats)
  rather than the web template's users/organizations/memberships/documents.

`src/auth/` follows the web template's context + pluggable-provider-factory
pattern (same file roles); `mock` and `ory` are implemented (see Known gaps).
`src/components/` splits into `ui/` (hand-rolled RN primitives — Button,
Card, Badge, Input, LoadingSpinner; no shadcn on native) and `shared/`
(ErrorView, FormField — a react-hook-form `Controller` wrapper). Styling is
always `StyleSheet.create()` with `src/lib/theme.ts` tokens; no inline
style objects.

### Types

`src/api/types.ts` holds hand-written placeholder types;
`src/api/generated/types.ts` is an empty placeholder until
`scripts/generate-types.sh` is run against a backend-exported OpenAPI spec
(`../specs/openapi.json`, same sourcing as react-template). Until then the
generate-from-OpenAPI convention is aspirational here.

## Realtime

Same Socket.IO client pattern as react-template (`SocketContext` +
`useSocket` + `useTaskEvents`, connect only while authenticated, path
`/ws/socket.io/`, capped reconnection backoff), with two mobile-specific
changes:

- **Auth**: token passed in the connect payload (`auth: { token }` read
  from SecureStore) instead of cookies; websocket transport only.
- **AppState lifecycle**: the socket disconnects when the app backgrounds
  and reconnects on foreground — web has no equivalent.

Event names/payloads match the backend contract in fastapi-template's
`realtime/contracts.py` (`task_status_changed`, `task_progress`,
`task_completed`, `task_failed`); handlers invalidate TanStack Query keys
on push.

> **Known gap:** `useTaskEvents` is implemented and tested but no screen
> consumes it yet — it ships ahead of a tasks UI, to keep the three-way
> contract (API / worker / clients) exercised. This is a confirmed decision
> (contract-only), not an open question: building a real tasks screen is
> blocked on `fastapi-template#62` (publishing `Task*Event` OpenAPI schemas),
> which a future tasks resource needs so `npm run generate:types` can produce
> real generated types instead of hand-rolled ones. Tracked by
> `mobile-template#6`.

## Mocks and testing

Copier's `use_mocks` answer sets `EXPO_PUBLIC_USE_MOCKS` in the generated environment. `src/config.ts` exports `USE_MOCKS`, which is true only for the exact string `true`. `src/api/items.ts` selects the in-memory `mockItemsApi` when enabled and the `fetchApi` implementation otherwise.

**No MSW** — React Native has no service workers, so mocking happens at the
API-client boundary instead of the network layer:

- `src/mocks/factories/` — seeded faker factories (`faker.seed(12345)`,
  same convention as react-template) + a pre-generated dataset.
- `src/mocks/mock-api.ts` — an in-memory `mockItemsApi` mirroring
  `itemsApi`'s shape with `resetMockApi()` for isolation.
- Tests `jest.mock('@/api/client')` or `jest.mock('@/api/items')` rather
  than intercepting fetch.

## Native Ory sessions

`src/auth/providers/ory.ts` owns the Ory session lifecycle. It exchanges
credentials through Kratos native flows, stores only the opaque Ory token in
SecureStore, and restores or revalidates it with `toSession` and
`X-Session-Token`. `src/api/client.ts` sends a Bearer form of that opaque token, only while the
provider holds a validated session, and only to the validated HTTPS API
gateway. It never parses the token. A gateway
`401` asks the provider to revalidate once through Kratos, coalesces concurrent
checks and never replays the application request. A `403` does not end a
session. Ory calls use `expo/fetch` with cookies omitted and redirects rejected.

The provider registers its active token and revalidation callback without an
API-to-provider import. Session generations and serialized SecureStore writes prevent a stale
restore, login, revalidation or logout from replacing or deleting a newer
session. Logout attempts remote revocation and local cleanup, then publishes a
sanitized outcome through provider state. Warnings remain in memory until the
login form displays them after the root transition through `/`. The root
observer clears TanStack Query once on authenticated-to-signed-out transitions;
`app/index.tsx` still owns the only auth route decision. Mock API tokens use a
separate `mock_auth_token` key, and Ory sessions never enter Socket.IO auth
payloads.

The SDK package is exact-pinned to `@ory/client-fetch@1.22.66`. Its declared
types and runtime exports are tested against redacted responses observed from
Kratos OSS v26.2.0. `tests/native/ory-session.tsx` and
`scripts/test-ory-session.mjs` stage a real-provider scenario only into a
disposable generated project; Copier excludes both harness files from ordinary
app output.

Jest (`jest-expo` preset — Vitest is not an option on RN) with Testing
Library RN. `tests/integration/` holds contract tests: frozen
URL/method/body assertions for every `itemsApi` method, and a
type-generation scaffolding check. CI (`ci.yml`) runs source Biome lint,
TypeScript and Jest coverage gates. The reusable
`.github/workflows/validate-template.yml` workflow checks what Copier
produces, so source CI alone is not the generated-project acceptance bar.

### Generated-project validation

`validate-template.yml` runs on pull requests targeting `main`, as a weekly
Expo drift check, and as a reusable workflow before template publication from
`main`. It has two four-variant matrix jobs, including an Ory configuration
with non-secret HTTPS bases. The `generated` job runs project
quality gates. The `validate` job waits for all generated checks and performs
production export and boot checks on a second fresh copy. Its required check
names are `validate (default)`, `validate (auth-enabled)`,
`validate (eas-disabled)` and `validate (ory)`; branch protection must require
all four. The
production job runs even when the generated job fails and reports failure for
that dependency, so a skipped required check cannot appear successful.

Each matrix leg templatizes the event revision and copies it into a unique,
empty directory under the runner's temporary directory. The default leg passes
only the required project name, so Copier derives the slug and bundle ID. The
other legs keep explicit answers for the authentication and EAS-disabled
variants. The generated Git repository must have an initial commit and no
remote. `TEMPLATE_VALIDATE_STRICT=1` is set only for Copier's setup task: it
rejects inherited `node_modules` or `package-lock.json` and returns failure for
missing setup inputs/tools or environment, npm and Git errors. Ordinary
project generation keeps its best-effort setup behavior.

The generated job resolves npm dependencies from scratch, then runs its local
Expo dependency alignment check, Biome, TypeScript, and Jest with the
repository coverage thresholds. A separate TypeScript file-list check requires
`app/index.tsx` and `src/config.ts` to be in the checked scope. Its default row
also creates a project from the previous stable template tag, updates it from
the current template, and compares the result with a fresh copy. The production
job resolves dependencies in its own fresh copy, exports a nonempty iOS
JavaScript bundle on Linux, then runs Expo prebuild and `assembleRelease` for
Android. The release APK must be signed. A fresh Android API 36 Google APIs
x86_64 emulator requires KVM, wipes device data, launches the APK, and checks
fresh accessibility dumps for the rendered package and expected screen text.
With current clean-storage routing, all four variants must reach the sign-in
screen. The Ory row also supplies non-secret HTTPS bases at build time. A broken generated bundle fails the iOS export; native build errors
fail APK assembly; a launch crash or missing screen marker fails the bounded
readiness probe. These gates keep template-only CI tooling outside generated
projects.

To reproduce setup locally, use Node 24, Python 3.12, Copier, Java 17 and the
Android SDK. Run `bash scripts/templatize.sh`, create a new empty destination
for each job, then set `TEMPLATE_VALIDATE_STRICT=1` for Copier:

```bash
copier copy .templatized "$DEST" --trust --defaults --data project_name="Test App"
```

Run the generated-project quality commands from the first copy. Use the second
fresh copy for `npx expo export --platform ios`, Android prebuild and release
assembly, then run the boot probe on a KVM-enabled Linux host. Keep each
destination outside the checkout and do not add a Git remote.

The iOS gate is a production JavaScript bundle export only. Native iOS
compilation and an iOS simulator launch remain untested because the workflow
runs on Linux.

## Deployment / release

No container/k8s surface — distribution is the app-store/Expo channel
(bundle identifier from the `bundle_id` Copier answer). The backend URL
comes from `EXPO_PUBLIC_API_URL` (`api_url` answer → `.env`), websockets
optionally from `EXPO_PUBLIC_WS_URL`. Merging arms auto-merge through
`.claude/project-config.yaml`'s `pr.auto_merge` seam once `main` requires
its CI checks (see §7 Principle 4); a repo without branch protection keeps
it `false` and waits on an operator. CI green is still the bar (see
`.claude/commands/ship-it.md`).

## Invariants (the short list)

Each item below is the quick-reference form; §7 Principles and §8
Anti-patterns give the fuller why and the trap each one guards against.

1. Server state lives in TanStack Query; screens never fetch directly.
2. Tokens live in SecureStore only. Ory `X-Session-Token` goes to Kratos;
   Ory Bearer tokens go only to the trusted HTTPS gateway for server-side
   `whoami` validation and never to Socket.IO. Never use AsyncStorage or assume
   browser cookies.
3. All styling via `StyleSheet.create()` + theme tokens; no inline styles.
4. Mocking happens at the API-client boundary (no MSW on RN); factories are
   seeded and deterministic.
5. Realtime event names/payloads follow the backend contract; sockets
   disconnect in background, reconnect in foreground.
6. Auth gating is the entry redirect in `app/index.tsx` — change it there,
   not per-screen.
7. Zero-violations bar: Biome, `tsc --noEmit`, and Jest must all pass
   clean; no suppressions without explicit approval.
8. Dependency pinning: generated projects resolve dependencies fresh from
   the registry rather than carrying a frozen lockfile (`package-lock.json`
   is excluded from Copier output in `copier.yaml` and
   `scripts/templatize.sh`). To keep that fresh resolution safe, every
   entry in `package.json`'s `dependencies` and `devDependencies` (33
   entries total: 23 `dependencies` + 10 `devDependencies`) is pinned to a
   minor range (`~`) — 15 of those were re-pinned from `^`/bare-exact to
   close the drift vector — except the Expo-SDK-managed native/ABI
   packages that `expo install --fix` keeps exact (`react`, `react-dom`,
   `react-native`, `react-native-reanimated`, `react-native-screens`,
   `react-native-worklets`), plus `@ory/client-fetch`, pinned to `1.22.66` so
   native flow behavior matches the observed Kratos baseline.
   `validate-template.yml` runs
   `npx expo install --check` against a fresh install on every push/PR
   (failing the PR, not `main`, on drift) and on a weekly `schedule:` so
   drift surfaces between PRs too. `tests/policy/dependency-pinning.test.ts`
   and `tests/policy/validate-template-workflow.test.ts` enforce both
   halves of this policy.

   Verification (2026-09-27): a fresh generated project with an intentional
   installed `expo-font@56.0.0` mismatch reported `Found outdated dependencies`
   and `npx expo install --check` exited with status 1.

## 7. Principles

1. **Server state has one owner** (`src/hooks/`). All server state is
   read/written through TanStack Query hooks there (e.g. `useItems.ts`'s
   `itemKeys` factory); screens never call `fetch`/`itemsApi` directly.
   Centralizing this keeps cache invalidation (list + dashboard stats)
   coherent instead of scattered per-screen — see Invariant 1.
2. **Generated and machine-managed files** (`src/api/generated/types.ts`,
   `package-lock.json`) **are refreshed via their own tooling, never
   hand-edited.** The former is produced by `npm run generate:types`
   (`scripts/generate-types.sh` → `npx openapi-typescript`) and the latter
   via `npx expo install --fix` / `npm update` (see commit `abadb4a`:
   "package-lock.json regenerated by npm; not hand-edited"). A hand-edit
   gets silently clobbered on the next regen and hides real drift between
   the source of truth (the OpenAPI spec, or the npm registry's in-range
   resolution) and what's committed.
3. **A relaxed quality gate carries an explicit expiry** (`jest.config.js`),
   not a silent permanent lowering. The Jest coverage floor
   (`coverageThreshold.global`: statements 51/branches 48/functions
   44/lines 52) is `floor(baseline) - 2` from a measured baseline, per issue
   #9's operator resolution to drop an unreachable 60% hard minimum — but
   the real 60% target and re-tightening the gate are tracked forward in
   issue #16, not forgotten (see `CLAUDE.md`'s Zero Violations Policy). This
   keeps CI meaningful today without pretending the gate is where it should
   end up.
4. **Auto-merge is armed through a config seam** (`.claude/project-config.yaml`),
   never assumed. Whether `ship-it` arms `gh pr merge --auto` is decided by
   `pr.auto_merge` there, not hard-coded — a repo without branch protection
   keeps it `false` so merges wait on an operator; this repo flips it to
   `true` only once main required its CI checks (see commit `e06843f`).
   This prevents auto-merge from bypassing checks on a repo that hasn't set
   up branch protection yet.

## 8. Anti-patterns

1. **Don't hand-edit anything under a generated/managed path** — `src/api/generated/types.ts` or `package-lock.json`.
   The former is marked `# AUTO-GENERATED from OpenAPI (don't edit)` in
   `CLAUDE.md`'s project structure; both get overwritten by their own
   regeneration command. An edit made by hand disappears on the next
   `npm run generate:types` or `npm install`/`expo install --fix` run and
   masks real spec/dependency drift instead of surfacing it.
2. **Don't fetch directly from a screen or bypass the hooks layer** — `src/hooks/`.
   Bypassing it breaks the coordinated cache invalidation that lives there
   (e.g. item mutations also invalidating dashboard-stats keys) and
   reintroduces the duplicate-fetch/stale-cache bugs Invariant 1 exists to
   prevent.
3. **Don't store tokens in `AsyncStorage` or assume a cookie jar.** Native
   RN has no cookie jar and `AsyncStorage` is unencrypted; `src/api/client.ts`
   relies on `expo-secure-store` + a Bearer header, while the Ory provider is
   the exception and sends its SecureStore token as `X-Session-Token` (see
   `src/auth/providers/ory.ts`; Invariant 2). Reaching for `AsyncStorage`
   "just for now" persists an insecure, unencrypted token store.
4. **Don't add a per-screen or per-group auth guard.** `(tabs)/_layout.tsx`
   deliberately does not re-check auth; the single guard lives in
   `app/index.tsx`'s entry redirect (Invariant 6). A second guard added at a
   screen or group layout duplicates gating logic that can drift out of
   sync with the entry redirect.

# Quick Start

Get the mobile app running in 5 steps.

## Prerequisites

- Node.js 24.x
- Expo Go app on your phone (or iOS Simulator / Android Emulator)

## Steps

### 1. Generate Project

```bash
copier copy ./mobile-template ./my-mobile-app
cd my-mobile-app
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` as needed:
```bash
EXPO_PUBLIC_API_URL=http://localhost:8000
EXPO_PUBLIC_USE_MOCKS=true
EXPO_PUBLIC_AUTH_PROVIDER=mock
EXPO_PUBLIC_ORY_SDK_URL=
```

Leave `EXPO_PUBLIC_USE_MOCKS=true` to try items and dashboard statistics without a backend. You can skip optional type generation and start the app in step 5. Type generation requires an exported OpenAPI specification.

For Ory native sessions, install the pinned SDK with
`npm install --save-exact @ory/client-fetch@1.22.66`, set
`EXPO_PUBLIC_AUTH_PROVIDER=ory`, set `EXPO_PUBLIC_USE_MOCKS=false`, and point
`EXPO_PUBLIC_ORY_SDK_URL` to an HTTPS Kratos public base and
`EXPO_PUBLIC_API_URL` to an HTTPS gateway base. The gateway validates opaque
Bearer tokens through Kratos `whoami`; the app does not use browser cookies or
send Ory tokens to Socket.IO.

### 4. Generate Types (Optional)

If you have a running FastAPI backend with an exported OpenAPI spec:

```bash
npm run generate:types
```

### 5. Start the App

```bash
npx expo start
```

Scan the QR code with Expo Go, or press `i` (iOS) / `a` (Android) to open in a simulator.

## Next Steps

- **Connect to backend:** Set `EXPO_PUBLIC_USE_MOCKS=false` and `EXPO_PUBLIC_API_URL` to your backend URL
- **Add screens:** Create files in `app/` directory (file-based routing)
- **Customize theme:** Edit `src/lib/theme.ts`
- **Run tests:** `npm test`
- **Lint:** `npm run lint`
- **Ship a build:** `eas build --profile preview`
- **Push an OTA update:** `eas update --channel preview`

See README's "Shipping & OTA Updates" section for the profile and channel details and the one-time `eas init` setup.

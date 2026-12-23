import type { FetchAPI } from '@ory/client-fetch'
import { fetch as expoFetch } from 'expo/fetch'

type NativeTransportErrorKind = 'configuration' | 'blocked'

export class NativeTransportError extends Error {
  constructor(readonly kind: NativeTransportErrorKind) {
    super(
      kind === 'configuration'
        ? 'Native transport configuration is invalid'
        : 'Native request target is not trusted'
    )
    this.name = 'NativeTransportError'
  }
}

interface TrustedBase {
  origin: string
  path: string
  sdkBasePath: string
}

function hasTraversalSegment(path: string): boolean {
  return path.split('/').some((part) => {
    let decoded = part
    for (let pass = 0; pass < 8; pass += 1) {
      if (
        decoded.includes('\\') ||
        decoded.split('/').some((segment) => segment === '.' || segment === '..')
      ) {
        return true
      }
      try {
        const next = decodeURIComponent(decoded)
        if (next === decoded) return false
        decoded = next
      } catch {
        return true
      }
    }
    return true
  })
}

function trustedBase(value: string | undefined): TrustedBase {
  if (
    !value ||
    value !== value.trim() ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#')
  ) {
    throw new NativeTransportError('configuration')
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new NativeTransportError('configuration')
  }

  const originalPath = value.match(/^https:\/\/[^/?#]*(\/[^?#]*)?/i)?.[1] ?? '/'
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    hasTraversalSegment(originalPath)
  ) {
    throw new NativeTransportError('configuration')
  }

  const path = parsed.pathname.replace(/\/+$/, '')
  return {
    origin: parsed.origin,
    path,
    sdkBasePath: `${parsed.origin}${path}`,
  }
}

function pathIsUnderBase(pathname: string, basePath: string): boolean {
  return basePath === '' || pathname === basePath || pathname.startsWith(`${basePath}/`)
}

export function resolveGatewayRequestUrl(baseUrl: string | undefined, endpoint: string): string {
  const base = trustedBase(baseUrl)
  if (
    !endpoint.startsWith('/') ||
    endpoint.startsWith('//') ||
    endpoint.includes('\\') ||
    endpoint.includes('#') ||
    hasTraversalSegment(endpoint.split(/[?#]/, 1)[0] ?? '')
  ) {
    throw new NativeTransportError('blocked')
  }

  let resolved: URL
  try {
    // Concatenated, not resolved as a relative reference: `items:batchGet`
    // would parse as a scheme.
    resolved = new URL(`${base.sdkBasePath}${endpoint}`)
  } catch {
    throw new NativeTransportError('blocked')
  }

  if (resolved.origin !== base.origin || !pathIsUnderBase(resolved.pathname, base.path)) {
    throw new NativeTransportError('blocked')
  }
  return resolved.toString()
}

function assertSdkTarget(base: TrustedBase, target: string): void {
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    throw new NativeTransportError('blocked')
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== base.origin ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    !pathIsUnderBase(parsed.pathname, base.path)
  ) {
    throw new NativeTransportError('blocked')
  }
}

export const nativeFetch: FetchAPI = async (input, init) => {
  return expoFetch(input, {
    ...init,
    credentials: 'omit',
    redirect: 'error',
  })
}

export function createOrySdkFetch(baseUrl: string): FetchAPI {
  const base = trustedBase(baseUrl)
  return (input, init) => {
    const target = input instanceof Request ? input.url : String(input)
    assertSdkTarget(base, target)
    return nativeFetch(input, init)
  }
}

export function createTrustedNativeFetch(baseUrl: string | undefined): {
  requestUrl: (endpoint: string) => string
  fetch: (url: string, init?: RequestInit) => Promise<Response>
} {
  const base = trustedBase(baseUrl)
  return {
    requestUrl: (endpoint) => resolveGatewayRequestUrl(baseUrl, endpoint),
    fetch: (url, init) => {
      assertSdkTarget(base, url)
      return nativeFetch(url, init)
    },
  }
}

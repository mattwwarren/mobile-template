/**
 * Metro runs the React Compiler on app code (`experiments.reactCompiler` in
 * app.json); Jest does not. These tests compile the mock provider the way Metro
 * does and run the output, so a rewrite that changes behaviour fails here.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { transformSync } from '@babel/core'

import { createStorageQueue } from '@/auth/providers/createStorageQueue'
import type { AuthProviderImplementation } from '@/auth/types'

const PROJECT_ROOT = path.resolve(__dirname, '../..')
const MOCK_PROVIDER_PATH = path.join(PROJECT_ROOT, 'src/auth/providers/mock.ts')

function compileLikeMetro(source: string, filename: string): string {
  const caller = {
    name: 'metro',
    bundler: 'metro',
    platform: 'ios',
    isDev: true,
    supportsReactCompiler: true,
    projectRoot: PROJECT_ROOT,
  }
  const result = transformSync(source, {
    filename,
    cwd: PROJECT_ROOT,
    configFile: path.join(PROJECT_ROOT, 'babel.config.js'),
    babelrc: false,
    caller,
  })
  if (!result?.code) throw new Error(`Babel produced no output for ${filename}`)
  return result.code
}

function loadCompiledMockProvider() {
  const effects: Array<() => void> = []
  const getItemAsync = jest.fn(async () => null)
  let state = { user: null, isLoading: true, error: null }
  const store = {
    getSnapshot: () => state,
    setState: (updates: Partial<typeof state>) => {
      state = { ...state, ...updates }
    },
    useStore: () => state,
  }
  const stubs: Record<string, unknown> = {
    react: { useEffect: (effect: () => void) => effects.push(effect) },
    'react/compiler-runtime': {
      c: (size: number) => new Array(size).fill(Symbol.for('react.memo_cache_sentinel')),
    },
    'expo-secure-store': {
      getItemAsync,
      setItemAsync: async () => undefined,
      deleteItemAsync: async () => undefined,
    },
    '@/api/client': {
      setMockAuthToken: async () => undefined,
      clearMockAuthToken: async () => undefined,
    },
    './createExternalStore': { createExternalAuthStore: () => store },
    './createStorageQueue': { createStorageQueue },
  }
  const stubbedRequire = (id: string): unknown => {
    if (id in stubs) return stubs[id]
    if (id.startsWith('@babel/runtime/')) return require(require.resolve(id))
    throw new Error(`Unexpected import in compiled mock provider: ${id}`)
  }

  const code = compileLikeMetro(readFileSync(MOCK_PROVIDER_PATH, 'utf8'), MOCK_PROVIDER_PATH)
  const compiled = { exports: {} as { createMockProvider: () => AuthProviderImplementation } }
  new Function('require', 'module', 'exports', code)(stubbedRequire, compiled, compiled.exports)

  return { provider: compiled.exports.createMockProvider(), effects, getItemAsync }
}

describe('mock provider compiled with the React Compiler', () => {
  it('has the compiler active for this caller (positive control)', () => {
    const code = compileLikeMetro(
      `import { useState } from 'react'
       export function useControl() {
         const [value] = useState(0)
         return { value }
       }`,
      path.join(PROJECT_ROOT, 'src/auth/providers/compilerControl.ts')
    )

    expect(code).toContain('react/compiler-runtime')
  })

  it('runs the restore effect without throwing', () => {
    const { provider, effects, getItemAsync } = loadCompiledMockProvider()
    provider.useAuthState()
    expect(effects).toHaveLength(1)

    expect(() => effects[0]?.()).not.toThrow()

    expect(getItemAsync).toHaveBeenCalledWith('mock_auth_user')
  })

  it('reports a session captured before logout and login as no longer current', async () => {
    const { provider } = loadCompiledMockProvider()
    await provider.login()
    const { isSessionCurrent } = provider.useAuthState()
    expect(isSessionCurrent()).toBe(true)

    await provider.logout()
    await provider.login()

    expect(isSessionCurrent()).toBe(false)
  })
})

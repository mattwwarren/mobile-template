import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FetchAPI } from '@ory/client-fetch'
import { Configuration, FrontendApi, ResponseError } from '@ory/client-fetch'
import { createOrySdkFetch } from '@/api/nativeTransport'

const mockNativeFetch = jest.fn()
jest.mock('expo/fetch', () => ({ fetch: (...args: unknown[]) => mockNativeFetch(...args) }))

interface Capture {
  status: number
  content_type: string | null
  body?: unknown
  body_empty?: boolean
}

interface Fixture {
  meta: { kratos_version: string }
  captures: Record<string, Capture>
  additional_captures: Record<string, Capture>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

const projectRoot = join(__dirname, '../..')
const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/kratos-native.json'), 'utf8')
) as Fixture
const observations = [
  ...Object.values(fixture.captures),
  ...Object.values(fixture.additional_captures),
]

function observed(predicate: (capture: Capture) => boolean): Capture {
  const capture = observations.find(predicate)
  if (!capture) throw new Error('Required Kratos observation was not recorded')
  return capture
}

function responseFor(capture: Capture): Response {
  const headers = capture.content_type ? { 'Content-Type': capture.content_type } : undefined
  if (capture.status === 204 || capture.body_empty || capture.body === '') {
    return new Response(null, { status: capture.status, headers })
  }
  return new Response(JSON.stringify(capture.body), { status: capture.status, headers })
}

describe('@ory/client-fetch v1.22.66 against observed Kratos v26.2.0 responses', () => {
  beforeEach(() => {
    mockNativeFetch.mockReset()
  })

  it('uses the recorded Kratos v26.2.0 baseline', () => {
    expect(fixture.meta.kratos_version).toBe('v26.2.0')
  })

  it('uses the installed runtime exports and native response contract', async () => {
    expect(typeof Configuration).toBe('function')
    expect(typeof FrontendApi).toBe('function')
    expect(typeof ResponseError).toBe('function')

    const createFlowCapture = observed(
      (capture) => capture.status === 200 && isRecord(capture.body) && isRecord(capture.body.ui)
    )
    const loginCapture = observed(
      (capture) =>
        capture.status === 200 &&
        isRecord(capture.body) &&
        typeof capture.body.session_token === 'string'
    )
    const whoamiCapture = observed(
      (capture) =>
        capture.status === 200 &&
        isRecord(capture.body) &&
        capture.body.active === true &&
        isRecord(capture.body.identity)
    )
    const wrongPasswordCapture = observed(
      (capture) =>
        capture.status === 400 &&
        isRecord(capture.body) &&
        isRecord(capture.body.ui) &&
        Array.isArray(capture.body.ui.messages)
    )
    const disabledCapture = observed(
      (capture) =>
        capture.status === 401 &&
        isRecord(capture.body) &&
        isRecord(capture.body.error) &&
        capture.body.error.message === 'identity is disabled'
    )
    const logoutCapture = observed((capture) => capture.status === 204)

    const captures = [
      createFlowCapture,
      loginCapture,
      whoamiCapture,
      wrongPasswordCapture,
      disabledCapture,
      logoutCapture,
    ]
    mockNativeFetch.mockImplementation(async () => responseFor(captures.shift() as Capture))
    const fetchApi = createOrySdkFetch('https://kratos.example.test/public')
    const api = new FrontendApi(
      new Configuration({ basePath: 'https://kratos.example.test/public', fetchApi })
    )

    const flow = await api.createNativeLoginFlow()
    expect(typeof flow.id).toBe('string')
    await api.updateLoginFlow({
      flow: flow.id,
      updateLoginFlowBody: {
        method: 'password',
        identifier: 'fixture-user@example.test',
        password: 'credential-canary',
      },
    })
    const session = await api.toSession({ xSessionToken: 'ory_st_fixture' })
    expect(session.active).toBe(true)
    expect(typeof session.identity?.id).toBe('string')

    const wrongPassword = await api
      .updateLoginFlow({
        flow: flow.id,
        updateLoginFlowBody: {
          method: 'password',
          identifier: 'fixture-user@example.test',
          password: 'wrong-password-canary',
        },
      })
      .catch((error: unknown) => error)
    expect(wrongPassword).toBeInstanceOf(ResponseError)
    if (!(wrongPassword instanceof ResponseError))
      throw new Error('Expected observed response error')
    const wrongPasswordBody: unknown = await wrongPassword.response.json()
    expect(isRecord(wrongPasswordBody) && isRecord(wrongPasswordBody.ui)).toBe(true)
    if (isRecord(wrongPasswordBody) && isRecord(wrongPasswordBody.ui)) {
      expect(wrongPasswordBody.ui.messages).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 4000006 })])
      )
    }

    const disabled = await api
      .updateLoginFlow({
        flow: flow.id,
        updateLoginFlowBody: {
          method: 'password',
          identifier: 'disabled-user@example.test',
          password: 'password-canary',
        },
      })
      .catch((error: unknown) => error)
    expect(disabled).toBeInstanceOf(ResponseError)
    if (!(disabled instanceof ResponseError))
      throw new Error('Expected disabled identity response error')
    const disabledBody: unknown = await disabled.response.json()
    expect(isRecord(disabledBody) && isRecord(disabledBody.error)).toBe(true)
    if (isRecord(disabledBody) && isRecord(disabledBody.error)) {
      expect(disabledBody.error.message).toBe('identity is disabled')
      expect(disabledBody.error.reason).toBe('This account was disabled.')
    }

    await expect(
      api.performNativeLogout({ performNativeLogoutBody: { session_token: 'ory_st_fixture' } })
    ).resolves.toBeUndefined()

    const requests = mockNativeFetch.mock.calls as Array<[string, RequestInit]>
    expect(requests).toHaveLength(6)
    expect(requests.map(([url, init]) => `${init.method} ${new URL(url).pathname}`)).toEqual([
      'GET /public/self-service/login/api',
      'POST /public/self-service/login',
      'GET /public/sessions/whoami',
      'POST /public/self-service/login',
      'POST /public/self-service/login',
      'DELETE /public/self-service/logout/api',
    ])
    expect(new URL(requests[3]?.[0] ?? 'https://example.test').searchParams.get('flow')).toBe(
      flow.id
    )
    expect(JSON.parse(String(requests[1]?.[1].body))).toEqual({
      method: 'password',
      identifier: 'fixture-user@example.test',
      password: 'credential-canary',
    })
    expect(new Headers(requests[2]?.[1].headers).get('x-session-token')).toBe('ory_st_fixture')
    expect(JSON.parse(String(requests[5]?.[1].body))).toEqual({ session_token: 'ory_st_fixture' })
    expect(
      requests.every(([, init]) => init.credentials === 'omit' && init.redirect === 'error')
    ).toBe(true)
  })

  it('fails closed when the host scenario harness is invoked without its gate inputs', () => {
    const script = join(projectRoot, 'scripts/test-ory-session.mjs')
    if (!existsSync(script)) {
      expect(existsSync(join(projectRoot, 'tests/native/ory-session.tsx'))).toBe(false)
      return
    }

    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
      timeout: 5000,
    })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toMatch(/^ORY_GATE_FAIL reason=missing_inputs$/m)
    expect(result.stderr).toBe('')
  })
})

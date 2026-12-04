import { beforeEach, describe, expect, it, vi } from 'vitest'
import { proxyGroupLatencyTestAPI, proxyLatencyTestAPI } from '../useApi'

const { get, create } = vi.hoisted(() => ({
  get: vi.fn(),
  create: vi.fn(),
}))

vi.mock('ky', () => ({ default: { create, get: vi.fn() } }))
vi.stubGlobal('useEndpointStore', () => ({ currentEndpoint: null }))
vi.stubGlobal('useRuntimeConfig', () => ({ public: { mockMode: false } }))

describe('manual latency tests validate deployed target statuses', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    create.mockReturnValue({ get })
    get.mockReturnValue({ json: vi.fn().mockResolvedValue({ delay: 123 }) })
  })

  it.each([
    ['https://chatgpt.com/robots.txt', '200'],
    ['https://www.gstatic.com/generate_204', '204'],
    ['https://registry-1.docker.io/v2/', '401'],
  ])(
    'validates %s for individual, provider and group probes',
    async (url, expected) => {
      for (const provider of ['', 'test-provider']) {
        await proxyLatencyTestAPI('test-node', provider, url, 5000)
        expect(get).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({
            searchParams: { url, timeout: 5000, expected },
          }),
        )
      }
      await proxyGroupLatencyTestAPI('OPENAI', url, 5000)
      expect(get).toHaveBeenLastCalledWith(
        'group/OPENAI/delay',
        expect.objectContaining({
          searchParams: { url, timeout: 5000, expected },
        }),
      )
    },
  )

  it('preserves custom target behavior', async () => {
    const url = 'https://custom.test/health'
    await proxyLatencyTestAPI('test-node', '', url, 5000)
    expect(get).toHaveBeenLastCalledWith(
      'proxies/test-node/delay',
      expect.objectContaining({ searchParams: { url, timeout: 5000 } }),
    )
  })
})

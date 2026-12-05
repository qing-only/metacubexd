import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { useProxiesStore } from '../proxies'

const apiMocks = vi.hoisted(() => ({
  fetchProxyProvidersAPI: vi.fn(),
  fetchProxiesAPI: vi.fn(),
  proxyLatencyTestAPI: vi.fn(),
  proxyGroupLatencyTestAPI: vi.fn(),
  selectProxyInGroupAPI: vi.fn(),
  unfixProxyInGroupAPI: vi.fn(),
  closeAllConnectionsAPI: vi.fn(),
}))

vi.mock('~/composables/useApi', async (importOriginal) => ({
  latencyTestExpectedStatus:
    (await importOriginal<typeof import('~/composables/useApi')>())
      .latencyTestExpectedStatus,
  closeAllConnectionsAPI: apiMocks.closeAllConnectionsAPI,
  closeSingleConnectionAPI: vi.fn(),
  fetchProxiesAPI: apiMocks.fetchProxiesAPI,
  fetchProxyProvidersAPI: apiMocks.fetchProxyProvidersAPI,
  proxyGroupLatencyTestAPI: apiMocks.proxyGroupLatencyTestAPI,
  proxyLatencyTestAPI: apiMocks.proxyLatencyTestAPI,
  proxyProviderHealthCheckAPI: vi.fn(),
  selectProxyInGroupAPI: apiMocks.selectProxyInGroupAPI,
  unfixProxyInGroupAPI: apiMocks.unfixProxyInGroupAPI,
  updateProxyProviderAPI: vi.fn(),
}))

const mockConfigStore = {
  autoCloseConns: false,
  latencyQualityMap: {
    NOT_CONNECTED: 0,
    MEDIUM: 200,
    HIGH: 500,
  },
  latencyTestTimeoutDuration: 5000,
  urlForLatencyTest: 'https://latency.test/default',
  // Mirrors the real store's default ('core') resolution: a group's own
  // testUrl wins, falling back to the dashboard url.
  resolveLatencyTestUrl: (groupTestUrl?: string | null) =>
    groupTestUrl || mockConfigStore.urlForLatencyTest,
}

vi.stubGlobal('useConfigStore', () => mockConfigStore)
vi.stubGlobal('useConnectionsStore', () => ({
  latestConnectionMsg: null,
  restructRawMsgToConnection: vi.fn(() => []),
}))

const recordTestResultMock = vi.fn()
const recordBatchResultsMock = vi.fn()
vi.stubGlobal('useNodeRecommendationStore', () => ({
  recordTestResult: recordTestResultMock,
  recordBatchResults: recordBatchResultsMock,
}))

function proxy(overrides: Record<string, unknown> = {}) {
  return {
    name: 'node-a',
    type: 'ss',
    extra: {},
    history: [],
    hidden: false,
    udp: false,
    xudp: false,
    tfo: false,
    now: '',
    ...overrides,
  }
}

describe('stores/proxies latency state', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    recordTestResultMock.mockReset()
    recordBatchResultsMock.mockReset()
    apiMocks.fetchProxyProvidersAPI.mockResolvedValue({ providers: {} })
  })

  it('dedupes group members so two providers contributing the same node name collapse to one entry', async () => {
    // mihomo lists a member once per provider, so two providers carrying a node
    // of the same name surface it twice in `all`. Every API (select / latency /
    // `now`) is name-keyed, so the duplicate is indistinguishable — keeping it
    // would light up two rows for one selection. Collapse it.
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        AI: proxy({
          name: 'AI',
          type: 'Selector',
          now: 'US_88',
          all: ['US_124', 'US_88', 'US_124', 'US_88'],
        }),
      },
    })

    const store = useProxiesStore()
    await store.fetchProxies()
    await nextTick()

    const group = store.proxies.find((p) => p.name === 'AI')
    expect(group?.all).toEqual(['US_124', 'US_88'])
  })

  it('tests a selector by group name and never overwrites its provider member', async () => {
    const url = 'https://latency.test/204'
    const leaf = proxy({
      extra: {
        [url]: { history: [{ time: '2026-05-19T13:17:31Z', delay: 64 }] },
      },
    })
    const group = (name: string, now: string) =>
      proxy({
        name,
        type: 'Selector',
        now,
        all: [now],
      })
    apiMocks.fetchProxyProvidersAPI.mockResolvedValue({
      providers: {
        subscription: {
          name: 'subscription',
          vehicleType: 'HTTP',
          proxies: [leaf],
        },
      },
    })
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        parent: group('parent', 'child'),
        child: group('child', leaf.name),
      },
    })
    const store = useProxiesStore()
    await store.fetchProxies()
    expect(store.getLatencyByName('parent', url)).toBe(0)
    expect(store.getLatencyByName(leaf.name, url)).toBe(64)

    apiMocks.proxyLatencyTestAPI.mockResolvedValueOnce({ delay: 42 })
    await store.proxyLatencyTest('parent', '', url, 5000)
    expect(apiMocks.proxyLatencyTestAPI).toHaveBeenLastCalledWith(
      'parent',
      '',
      url,
      5000,
    )
    expect(store.getLatencyByName('parent', url)).toBe(42)
    expect(store.getLatencyByName(leaf.name, url)).toBe(64)
    expect(store.getLatencyByName('child', url)).toBe(0)

    apiMocks.proxyLatencyTestAPI.mockResolvedValueOnce({ delay: 51 })
    await store.proxyLatencyTest(leaf.name, 'subscription', url, 5000)
    expect(apiMocks.proxyLatencyTestAPI).toHaveBeenLastCalledWith(
      leaf.name,
      'subscription',
      url,
      5000,
    )
    expect(store.getLatencyByName('parent', url)).toBe(42)
    expect(store.getLatencyByName(leaf.name, url)).toBe(51)

    let finishProbe!: (value: { delay: number }) => void
    apiMocks.proxyLatencyTestAPI.mockReturnValueOnce(
      new Promise((resolve) => {
        finishProbe = resolve
      }),
    )
    const testing = store.proxyLatencyTest('parent', '', url, 5000)
    expect(store.isTesting('parent')).toBe(true)
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        parent: group('parent', 'child'),
        child: group('child', 'DIRECT'),
        DIRECT: proxy({ name: 'DIRECT', type: 'Direct' }),
      },
    })
    await store.fetchProxies()
    expect(store.getLatencyByName('parent', url)).toBe(0)
    expect(store.getLatencyHistoryByName('parent', url)).toEqual([])
    finishProbe({ delay: 92 })
    await testing
    expect(store.isTesting('parent')).toBe(false)
    expect(store.getLatencyByName('parent', url)).toBe(0)
  })

  it('reads cached URLTest results through nested selectors', async () => {
    const url = 'https://www.gstatic.com/generate_204'
    const otherUrl = 'https://latency.test/other'
    const history = (delay: number) => [{ time: '2026-05-19T13:17:31Z', delay }]
    const result = (now: string, selectedProxy = 'AUTO') => ({
      proxies: {
        GLOBAL: proxy({
          name: 'GLOBAL',
          type: 'Selector',
          now: 'PROXY',
          all: ['PROXY', 'AUTO'],
        }),
        PROXY: proxy({
          name: 'PROXY',
          type: 'Selector',
          now: selectedProxy,
          all: ['AUTO', 'node-a'],
        }),
        AUTO: proxy({
          name: 'AUTO',
          type: 'URLTest',
          testUrl: url,
          now,
          all: ['node-a', 'node-b'],
          extra: { [url]: { history: history(333) } },
        }),
        'node-a': proxy({ extra: { [url]: { history: history(174) } } }),
        'node-b': proxy({
          name: 'node-b',
          extra: {
            [url]: { history: history(0) },
            [otherUrl]: { history: history(10) },
          },
        }),
      },
    })
    apiMocks.fetchProxiesAPI.mockResolvedValueOnce(result('node-a'))
    const store = useProxiesStore()
    await store.fetchProxies()
    for (const group of ['GLOBAL', 'PROXY', 'AUTO']) {
      expect(store.resolveProxyLatencyTestUrl(group, null)).toBe(url)
      expect(store.getLatencyByName(group, null)).toBe(174)
      expect(store.getLatencyHistoryByName(group, null)).toEqual(history(174))
    }

    apiMocks.fetchProxiesAPI.mockResolvedValueOnce(result('node-b'))
    await store.fetchProxies()
    for (const group of ['GLOBAL', 'PROXY', 'AUTO']) {
      expect(store.getLatencyByName(group, null)).toBe(0)
      expect(store.getLatencyHistoryByName(group, null)).toEqual(history(0))
    }

    apiMocks.fetchProxiesAPI.mockResolvedValueOnce(result('node-b', 'node-a'))
    await store.fetchProxies()
    expect(store.getLatencyHistoryByName('PROXY', url)).toEqual([])
    expect(apiMocks.proxyLatencyTestAPI).not.toHaveBeenCalled()
    expect(apiMocks.proxyGroupLatencyTestAPI).not.toHaveBeenCalled()
  })

  it('uses a load-balancing group as its own probe target', async () => {
    const url = 'https://latency.test/204'
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        balance: proxy({
          name: 'balance',
          type: 'LoadBalance',
          now: 'node-a',
          all: ['node-a'],
        }),
        'node-a': proxy({
          extra: {
            [url]: { history: [{ time: '2026-05-19T13:17:31Z', delay: 64 }] },
          },
        }),
      },
    })
    const store = useProxiesStore()
    await store.fetchProxies()
    expect(store.getLatencyByName('balance', url)).toBe(0)
    apiMocks.proxyLatencyTestAPI.mockResolvedValueOnce({ delay: 30 })
    await store.proxyLatencyTest('balance', '', url, 5000)
    expect(apiMocks.proxyLatencyTestAPI).toHaveBeenLastCalledWith(
      'balance',
      '',
      url,
      5000,
    )
    expect(store.getLatencyByName('balance', url)).toBe(30)
    expect(store.getLatencyByName('node-a', url)).toBe(64)
  })

  it('preserves the previous latency value while an individual test is in flight', async () => {
    let resolveLatency!: (value: { delay: number }) => void
    apiMocks.proxyLatencyTestAPI.mockReturnValue(
      new Promise((resolve) => {
        resolveLatency = resolve
      }),
    )

    const store = useProxiesStore()
    store.__seed({
      nodes: {
        'node-a': {
          name: 'node-a',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {
            [mockConfigStore.urlForLatencyTest]: [
              { time: '2026-05-19T13:17:31.000Z', delay: 88 },
            ],
            'https://latency.test/old': [
              { time: '2026-05-19T13:15:31.000Z', delay: 66 },
            ],
          },
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '',
        },
      },
      latency: {
        'node-a': {
          [mockConfigStore.urlForLatencyTest]: 88,
          'https://latency.test/old': 66,
        },
      },
    })

    const testing = store.proxyLatencyTest('node-a', '', null, null)

    // The Latency pill renders a spinner via proxyLatencyTestingMap; the
    // underlying value should stay at its previous reading so that on failure
    // we don't leak "---" out the other side.
    expect(store.proxyLatencyTestingMap['node-a']).toBe(true)
    expect(store.getLatencyByName('node-a', null)).toBe(88)
    expect(store.getLatencyHistoryByName('node-a', null)).toEqual([
      { time: '2026-05-19T13:17:31.000Z', delay: 88 },
    ])

    resolveLatency({ delay: 42 })
    await testing
  })

  it('appends new latency to history while preserving prior entries', async () => {
    apiMocks.proxyLatencyTestAPI.mockResolvedValue({ delay: 42 })

    const store = useProxiesStore()
    store.__seed({
      nodes: {
        'node-a': {
          name: 'node-a',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {
            [mockConfigStore.urlForLatencyTest]: [
              { time: '2026-05-19T13:17:31.000Z', delay: 88 },
            ],
          },
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '',
        },
      },
      latency: {
        'node-a': {
          [mockConfigStore.urlForLatencyTest]: 88,
        },
      },
    })

    await store.proxyLatencyTest('node-a', '', null, null)

    expect(store.getLatencyByName('node-a', null)).toBe(42)

    const history = store.getLatencyHistoryByName('node-a', null)
    expect(history).toHaveLength(2)
    expect(history[0]).toEqual({
      time: '2026-05-19T13:17:31.000Z',
      delay: 88,
    })
    expect(history[1]?.delay).toBe(42)
    expect(typeof history[1]?.time).toBe('string')
  })

  it('clears stale latency and records failure when an individual test errors', async () => {
    apiMocks.proxyLatencyTestAPI.mockRejectedValue(new Error('boom'))

    const store = useProxiesStore()
    store.__seed({
      nodes: {
        'node-a': {
          name: 'node-a',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {
            [mockConfigStore.urlForLatencyTest]: [
              { time: '2026-05-19T13:17:31.000Z', delay: 88 },
            ],
          },
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '',
        },
      },
      latency: {
        'node-a': {
          [mockConfigStore.urlForLatencyTest]: 88,
        },
      },
    })

    await store.proxyLatencyTest('node-a', '', null, null)

    expect(store.getLatencyByName('node-a', null)).toBe(0)

    const history = store.getLatencyHistoryByName('node-a', null)
    expect(history).toHaveLength(2)
    expect(history[1]?.delay).toBe(0)

    expect(recordTestResultMock).toHaveBeenCalledWith('node-a', null, false)
  })

  it('uses the failed kernel probe instead of a positive single-node delay', async () => {
    const url = 'https://chatgpt.com/robots.txt'
    apiMocks.proxyLatencyTestAPI.mockResolvedValue({ delay: 120 })
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: {} })
    apiMocks.fetchProxyProvidersAPI.mockResolvedValue({
      providers: {
        subscription: {
          name: 'subscription',
          proxies: [
            proxy({
              extra: {
                [url]: {
                  alive: false,
                  history: [{ time: '2026-05-19T13:18:00.000Z', delay: 0 }],
                },
              },
            }),
          ],
        },
      },
    })

    const store = useProxiesStore()
    await store.proxyLatencyTest('node-a', 'subscription', url, null)

    expect(store.getLatencyByName('node-a', url)).toBe(0)
    expect(store.getLatencyHistoryByName('node-a', url)).toHaveLength(1)
    expect(store.getLatencyHistoryByName('node-a', url)[0]?.delay).toBe(0)
    expect(recordTestResultMock).toHaveBeenCalledWith('node-a', null, false)
  })

  it('uses kernel results for group counts and recommendations', async () => {
    const url = 'https://chatgpt.com/robots.txt'
    apiMocks.proxyGroupLatencyTestAPI.mockResolvedValue({
      'node-a': 120,
      'node-b': 95,
      'node-c': 51,
    })
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        OPENAI: proxy({
          name: 'OPENAI',
          type: 'URLTest',
          testUrl: url,
          all: ['node-a', 'node-b', 'node-c'],
        }),
        'node-a': proxy({
          extra: {
            [url]: {
              alive: false,
              history: [{ time: '2026-05-19T13:18:00.000Z', delay: 0 }],
            },
          },
        }),
        'node-b': proxy({
          name: 'node-b',
          extra: {
            [url]: {
              alive: true,
              history: [{ time: '2026-05-19T13:18:00.000Z', delay: 96 }],
            },
          },
        }),
        'node-c': proxy({ name: 'node-c', history: [{ delay: 51 }] }),
      },
    })

    const store = useProxiesStore()
    await store.fetchProxies()
    await store.proxyGroupLatencyTest('OPENAI')

    expect(store.aliveNodeNames(['node-a', 'node-b', 'node-c'], url)).toEqual([
      'node-b',
    ])
    expect(store.getLatencyByName('node-b', url)).toBe(96)
    expect(store.getLatencyHistoryByName('node-c', url)).toEqual([])
    expect(recordBatchResultsMock).toHaveBeenCalledWith({
      'node-a': 0,
      'node-b': 96,
    })
  })

  it('probes each member when the panel selects a different URL from the group', async () => {
    const coreUrl = 'https://chatgpt.com/robots.txt'
    const panelUrl = 'https://www.gstatic.com/generate_204'
    const resolveUrl = vi
      .spyOn(mockConfigStore, 'resolveLatencyTestUrl')
      .mockReturnValue(panelUrl)
    apiMocks.proxyLatencyTestAPI.mockResolvedValue({ delay: 120 })
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        OPENAI: proxy({
          name: 'OPENAI',
          type: 'URLTest',
          testUrl: coreUrl,
          all: ['node-a'],
        }),
        'node-a': proxy({
          extra: {
            [panelUrl]: {
              alive: true,
              history: [{ time: '2026-05-19T13:18:00.000Z', delay: 96 }],
            },
          },
        }),
      },
    })

    try {
      const store = useProxiesStore()
      await store.fetchProxies()
      await store.proxyGroupLatencyTest('OPENAI')

      expect(apiMocks.proxyGroupLatencyTestAPI).not.toHaveBeenCalled()
      expect(apiMocks.proxyLatencyTestAPI).toHaveBeenCalledWith(
        'node-a',
        '',
        panelUrl,
        5000,
      )
      expect(recordBatchResultsMock).toHaveBeenCalledWith({ 'node-a': 96 })
    } finally {
      resolveUrl.mockRestore()
    }
  })

  it('uses the kernel probe result for manual provider tests', async () => {
    const url = 'https://www.gstatic.com/generate_204'
    apiMocks.proxyLatencyTestAPI.mockResolvedValue({ delay: 120 })
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: {} })
    apiMocks.fetchProxyProvidersAPI.mockResolvedValue({
      providers: {
        subscription: {
          name: 'subscription',
          testUrl: url,
          proxies: [
            proxy({
              extra: {
                [url]: {
                  alive: false,
                  history: [{ time: '2026-05-19T13:18:00.000Z', delay: 0 }],
                },
              },
            }),
          ],
        },
      },
    })

    const store = useProxiesStore()
    await store.fetchProxies()
    await store.proxyProviderLatencyTest('subscription')

    expect(store.getLatencyByName('node-a', url)).toBe(0)
    expect(recordBatchResultsMock).toHaveBeenCalledWith({ 'node-a': 0 })
    expect(recordTestResultMock).not.toHaveBeenCalledWith('node-a', 120, true)
  })

  it('clears stale latency when a group latency test fails', async () => {
    apiMocks.proxyGroupLatencyTestAPI.mockRejectedValue(
      new Error('Request timed out'),
    )
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: {} })

    const store = useProxiesStore()
    store.proxies = [
      {
        name: 'GROUP',
        type: 'Selector',
        all: ['node-a', 'node-b'],
        extra: {},
        history: [],
        hidden: false,
        udp: false,
        xudp: false,
        tfo: false,
        now: 'node-a',
      } as never,
    ]
    store.__seed({
      nodes: {
        'node-a': {
          name: 'node-a',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {
            [mockConfigStore.urlForLatencyTest]: [
              { time: '2026-05-19T13:17:31.000Z', delay: 88 },
            ],
          },
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '',
        },
        'node-b': {
          name: 'node-b',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {},
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '',
        },
      },
      latency: {
        'node-a': { [mockConfigStore.urlForLatencyTest]: 88 },
        'node-b': { [mockConfigStore.urlForLatencyTest]: 120 },
      },
    })

    // Must not reject — store should swallow the network failure.
    await expect(store.proxyGroupLatencyTest('GROUP')).resolves.toBeUndefined()

    expect(store.proxyGroupLatencyTestingMap.GROUP).toBe(false)
    expect(recordBatchResultsMock).toHaveBeenCalledWith({
      'node-a': 0,
      'node-b': 0,
    })

    expect(store.getLatencyByName('node-a', null)).toBe(0)
    expect(store.getLatencyByName('node-b', null)).toBe(0)

    const aHistory = store.getLatencyHistoryByName('node-a', null)
    expect(aHistory).toHaveLength(2)
    expect(aHistory[1]?.delay).toBe(0)

    const bHistory = store.getLatencyHistoryByName('node-b', null)
    expect(bHistory).toHaveLength(1)
    expect(bHistory[0]?.delay).toBe(0)
  })

  it('batch-tests every provider node via the provider health-check endpoint', async () => {
    apiMocks.proxyLatencyTestAPI
      .mockResolvedValueOnce({ delay: 120 })
      .mockResolvedValueOnce({ delay: 88 })
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: {} })

    const store = useProxiesStore()
    store.proxyProviders = [
      {
        name: '订阅',
        vehicleType: 'HTTP',
        updatedAt: '2026-05-27T00:00:00.000Z',
        testUrl: 'https://latency.test/provider',
        timeout: 3000,
        proxies: [{ name: 'node-a' }, { name: 'node-b' }],
      } as never,
    ]
    store.__seed({
      nodes: {
        'node-a': {
          name: 'node-a',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {},
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '订阅',
        },
        'node-b': {
          name: 'node-b',
          alive: true,
          udp: false,
          tfo: false,
          latencyTestHistory: {},
          latency: '',
          xudp: false,
          type: 'ss',
          provider: '订阅',
        },
      },
    })

    await store.proxyProviderLatencyTest('订阅')

    expect(apiMocks.proxyLatencyTestAPI).toHaveBeenCalledTimes(2)
    expect(apiMocks.proxyLatencyTestAPI).toHaveBeenNthCalledWith(
      1,
      'node-a',
      '订阅',
      'https://latency.test/provider',
      3000,
    )
    expect(apiMocks.proxyLatencyTestAPI).toHaveBeenNthCalledWith(
      2,
      'node-b',
      '订阅',
      'https://latency.test/provider',
      3000,
    )
    expect(recordBatchResultsMock).toHaveBeenCalledWith({
      'node-a': 120,
      'node-b': 88,
    })
    expect(
      store.getLatencyByName('node-a', 'https://latency.test/provider'),
    ).toBe(120)
    expect(
      store.getLatencyByName('node-b', 'https://latency.test/provider'),
    ).toBe(88)
    expect(store.proxyProviderLatencyTestingMap['订阅']).toBe(false)
  })

  it('unfixes an automatic group and refreshes proxies', async () => {
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: {} })

    const store = useProxiesStore()
    await store.unfixProxyInGroup('AUTO')

    expect(apiMocks.unfixProxyInGroupAPI).toHaveBeenCalledWith('AUTO')
    expect(apiMocks.fetchProxiesAPI).toHaveBeenCalled()
  })

  it('shows the confirmed selection while provider data is still loading', async () => {
    const group = proxy({
      name: 'PROXY',
      type: 'Selector',
      now: 'node-a',
      all: ['node-a', 'node-b'],
    })
    const snapshot = { proxies: { PROXY: group } }
    apiMocks.fetchProxiesAPI.mockResolvedValue(snapshot)
    const store = useProxiesStore()
    await store.fetchProxies()

    const oldProviders = Promise.withResolvers<{ providers: object }>()
    const newProviders = Promise.withResolvers<{ providers: object }>()
    apiMocks.fetchProxyProvidersAPI
      .mockReturnValueOnce(oldProviders.promise)
      .mockReturnValueOnce(newProviders.promise)

    const oldFetch = store.fetchProxies()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: { PROXY: { ...group, now: 'node-b' } },
    })
    apiMocks.selectProxyInGroupAPI.mockResolvedValueOnce(undefined)
    await store.selectProxyInGroup(group, 'node-b')
    expect(store.proxies[0]?.now).toBe('node-b')
    expect(store.getNode('PROXY')?.selectedNodeName).toBe('node-b')

    oldProviders.resolve({ providers: {} })
    await oldFetch
    expect(store.proxies[0]?.now).toBe('node-b')
    newProviders.resolve({ providers: {} })
  })

  it('submits consecutive choices in order even after a rejection', async () => {
    const group = proxy({
      name: 'PROXY',
      type: 'Selector',
      now: 'node-a',
      all: ['node-a', 'node-b', 'node-c'],
    })
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: { PROXY: group } })
    const store = useProxiesStore()
    await store.fetchProxies()

    const firstRequest = Promise.withResolvers<void>()
    const secondRequest = Promise.withResolvers<void>()
    apiMocks.selectProxyInGroupAPI
      .mockReturnValueOnce(firstRequest.promise)
      .mockReturnValueOnce(secondRequest.promise)
    const first = store.selectProxyInGroup(group, 'node-b')
    const firstRejected = expect(first).rejects.toThrow('proxy not exist')
    const second = store.selectProxyInGroup(group, 'node-c')
    await nextTick()
    await nextTick()
    expect(apiMocks.selectProxyInGroupAPI.mock.calls).toEqual([
      ['PROXY', 'node-b'],
    ])
    expect(store.proxies[0]?.now).toBe('node-a')

    firstRequest.reject(new Error('proxy not exist'))
    await firstRejected
    await vi.waitFor(() =>
      expect(apiMocks.selectProxyInGroupAPI).toHaveBeenLastCalledWith(
        'PROXY',
        'node-c',
      ),
    )
    expect(store.proxies[0]?.now).toBe('node-a')
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: { PROXY: { ...group, now: 'node-c' } },
    })
    secondRequest.resolve()
    await second
    expect(store.proxies[0]?.now).toBe('node-c')
  })

  it('notifies node recommendation store after a proxy group latency test', async () => {
    apiMocks.proxyGroupLatencyTestAPI.mockResolvedValue({
      'node-a': 120,
      'node-b': 0,
    })
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        GROUP: {
          name: 'GROUP',
          type: 'Selector',
          all: ['node-a', 'node-b'],
          extra: {},
          history: [],
          hidden: false,
          udp: false,
          xudp: false,
          tfo: false,
          now: 'node-a',
        },
        'node-a': proxy({
          name: 'node-a',
          history: [{ time: '2026-05-19T13:18:00.000Z', delay: 120 }],
        }),
        'node-b': proxy({ name: 'node-b' }),
      },
    })

    const store = useProxiesStore()
    await store.proxyGroupLatencyTest('GROUP')

    expect(recordBatchResultsMock).toHaveBeenCalledWith({
      'node-a': 120,
      'node-b': 0,
    })
    expect(store.getLatencyByName('node-a', null)).toBe(120)
    expect(store.getLatencyByName('node-b', null)).toBe(0)
  })

  it('drops stale latency when fresh proxy data has no successful history', async () => {
    const store = useProxiesStore()
    store.__seed({
      latency: {
        'node-a': {
          [mockConfigStore.urlForLatencyTest]: 88,
        },
      },
    })
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          history: [],
        }),
      },
    })

    await store.fetchProxies()
    await nextTick()

    expect(store.getLatencyByName('node-a', null)).toBe(0)
    expect(store.getLatencyHistoryByName('node-a', null)).toEqual([])
  })

  it('does not reuse provider latency for an untested dashboard URL', async () => {
    const store = useProxiesStore()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          name: 'node-a',
          type: 'vless',
          // Backend only has a reading under the provider's health-check url;
          // the global url (used by the proxies view) was never measured.
          extra: {
            'https://latency.test/provider': {
              history: [{ time: '2026-05-19T13:17:31.000Z', delay: 506 }],
            },
          },
          history: [],
        }),
      },
    })

    await store.fetchProxies()
    await nextTick()

    // Provider view (queries the provider url) shows the real value.
    expect(
      store.getLatencyByName('node-a', 'https://latency.test/provider'),
    ).toBe(506)

    expect(store.getLatencyByName('node-a', null)).toBe(0)
  })

  it('does not reuse provider history for an untested dashboard URL', async () => {
    const store = useProxiesStore()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          name: 'node-a',
          type: 'vless',
          extra: {
            'https://latency.test/provider': {
              history: [{ time: '2026-05-19T13:17:31.000Z', delay: 506 }],
            },
          },
          history: [],
        }),
      },
    })

    await store.fetchProxies()
    await nextTick()

    expect(store.getLatencyHistoryByName('node-a', null)).toEqual([])
  })

  it('keeps failed target readings even when a provider reading is healthy', async () => {
    const store = useProxiesStore()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          name: 'node-a',
          type: 'vless',
          extra: {
            'https://latency.test/provider': {
              history: [{ time: '2026-05-19T13:17:31.000Z', delay: 506 }],
            },
          },
          testUrl: mockConfigStore.urlForLatencyTest,
          history: [
            { time: '2026-05-19T13:16:31.000Z', delay: 0 },
            { time: '2026-05-19T13:17:31.000Z', delay: 0 },
          ],
        }),
      },
    })

    await store.fetchProxies()
    await nextTick()

    expect(store.getLatencyByName('node-a', null)).toBe(0)
    expect(store.getLatencyHistoryByName('node-a', null)).toEqual([
      { time: '2026-05-19T13:16:31.000Z', delay: 0 },
      { time: '2026-05-19T13:17:31.000Z', delay: 0 },
    ])
  })

  it('keeps the requested test url history when it has a successful probe', async () => {
    const store = useProxiesStore()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          name: 'node-a',
          type: 'vless',
          extra: {
            'https://latency.test/provider': {
              history: [{ time: '2026-05-19T13:18:31.000Z', delay: 506 }],
            },
          },
          testUrl: mockConfigStore.urlForLatencyTest,
          history: [
            { time: '2026-05-19T13:17:31.000Z', delay: 88 },
            { time: '2026-05-19T13:18:31.000Z', delay: 0 },
          ],
        }),
      },
    })

    await store.fetchProxies()
    await nextTick()

    expect(store.getLatencyByName('node-a', null)).toBe(0)
    expect(store.getLatencyHistoryByName('node-a', null)).toEqual([
      { time: '2026-05-19T13:17:31.000Z', delay: 88 },
      { time: '2026-05-19T13:18:31.000Z', delay: 0 },
    ])
  })
  it('does not label untagged generic history as a dashboard measurement', async () => {
    const store = useProxiesStore()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          history: [{ time: '2026-05-19T13:18:00.000Z', delay: 88 }],
        }),
      },
    })
    await store.fetchProxies()
    expect(store.getLatencyByName('node-a', null)).toBe(0)
    expect(store.getLatencyHistoryByName('node-a', null)).toEqual([])
  })

  it('counts healthy members for the requested target only', async () => {
    const target = 'https://chatgpt.com/robots.txt'
    const provider = 'https://www.gstatic.com/generate_204'
    const store = useProxiesStore()
    apiMocks.fetchProxiesAPI.mockResolvedValue({
      proxies: {
        'node-a': proxy({
          alive: true,
          extra: {
            [target]: {
              history: [{ time: '2026-05-19T13:18:00.000Z', delay: 0 }],
            },
            [provider]: {
              history: [{ time: '2026-05-19T13:18:00.000Z', delay: 506 }],
            },
          },
        }),
      },
    })
    await store.fetchProxies()
    expect(store.aliveNodeNames(['node-a'], target)).toEqual([])
    expect(store.aliveNodeNames(['node-a'], provider)).toEqual(['node-a'])
    expect(store.getLatencyByName('node-a', target)).toBe(0)
    expect(store.getLatencyByName('node-a', provider)).toBe(506)
  })
})

describe('stores/proxies read model', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    apiMocks.fetchProxyProvidersAPI.mockResolvedValue({ providers: {} })
  })

  it('getNode returns an honest view and never leaks latency-as-now', () => {
    const store = useProxiesStore()
    store.__seed({
      nodes: {
        GROUP: {
          name: 'GROUP',
          alive: undefined,
          udp: false,
          tfo: false,
          xudp: false,
          type: 'selector',
          latency: 'leaf', // the kernel's `now` alias lives in `latency`
          provider: '',
          latencyTestHistory: {},
        },
        leaf: {
          name: 'leaf',
          alive: true,
          udp: true,
          tfo: false,
          xudp: false,
          type: 'ss',
          latency: '',
          provider: 'subA',
          latencyTestHistory: {},
        },
      },
    })

    const group = store.getNode('GROUP')!
    expect(group.selectedNodeName).toBe('leaf')
    expect(group).not.toHaveProperty('latency')

    const leaf = store.getNode('leaf')!
    expect(leaf.selectedNodeName).toBeUndefined()
    expect(leaf.alive).toBe(true)
    expect(leaf.provider).toBe('subA')
    expect(store.getNode('missing')).toBeUndefined()
  })

  it('aliveNodeNames / nodeNames query the hidden map', () => {
    const store = useProxiesStore()
    store.__seed({
      nodes: {
        a: {
          name: 'a',
          alive: true,
          udp: false,
          tfo: false,
          xudp: false,
          type: 'ss',
          latency: '',
          provider: '',
          latencyTestHistory: {},
        },
        b: {
          name: 'b',
          alive: false,
          udp: false,
          tfo: false,
          xudp: false,
          type: 'ss',
          latency: '',
          provider: '',
          latencyTestHistory: {},
        },
      },
    })
    expect(store.aliveNodeNames(['a', 'b', 'missing'])).toEqual(['a'])
    expect(store.nodeNames().sort()).toEqual(['a', 'b'])
  })

  it('isTesting ORs node, provider and group flags', () => {
    const store = useProxiesStore()
    expect(store.isTesting('n')).toBe(false)
    store.proxyLatencyTestingMap.n = true
    expect(store.isTesting('n')).toBe(true)
    store.proxyLatencyTestingMap.n = false
    store.proxyProviderLatencyTestingMap.p = true
    expect(store.isTesting('n', { providerName: 'p' })).toBe(true)
    expect(store.isTesting('n')).toBe(false)
    store.proxyProviderLatencyTestingMap.p = false
    store.proxyGroupLatencyTestingMap.g = true
    expect(store.isTesting('n', { groupName: 'g' })).toBe(true)
    expect(store.isTesting('n', { providerName: 'p' })).toBe(false)
  })
})

describe('stores/proxies closeAllConnections', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockConfigStore.autoCloseConns = false
  })

  it('closes every connection when autoCloseConns is enabled', async () => {
    mockConfigStore.autoCloseConns = true

    const store = useProxiesStore()
    await store.closeAllConnections()

    expect(apiMocks.closeAllConnectionsAPI).toHaveBeenCalledTimes(1)
  })

  it('does nothing when autoCloseConns is disabled', async () => {
    mockConfigStore.autoCloseConns = false

    const store = useProxiesStore()
    await store.closeAllConnections()

    expect(apiMocks.closeAllConnectionsAPI).not.toHaveBeenCalled()
  })

  it('proxiesLoaded flips true after a successful fetch (drives the empty/loading state)', async () => {
    apiMocks.fetchProxiesAPI.mockResolvedValue({ proxies: {} })

    const store = useProxiesStore()
    expect(store.proxiesLoaded).toBe(false)
    await store.fetchProxies()
    expect(store.proxiesLoaded).toBe(true)
  })

  it('proxiesLoaded stays true even when the fetch rejects (no permanent skeleton)', async () => {
    apiMocks.fetchProxiesAPI.mockRejectedValue(new Error('boom'))

    const store = useProxiesStore()
    await expect(store.fetchProxies()).rejects.toThrow('boom')
    expect(store.proxiesLoaded).toBe(true)
  })
})

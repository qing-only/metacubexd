import type {
  Proxy,
  ProxyNodeWithProvider,
  ProxyProvider,
  ProxyWithProvider,
} from '~/types'
import { defineStore } from 'pinia'
import { shallowReactive } from 'vue'
import {
  closeAllConnectionsAPI,
  closeSingleConnectionAPI,
  fetchProxiesAPI,
  fetchProxyProvidersAPI,
  latencyTestExpectedStatus,
  proxyGroupLatencyTestAPI,
  proxyLatencyTestAPI,
  selectProxyInGroupAPI,
  unfixProxyInGroupAPI,
  updateProxyProviderAPI,
} from '~/composables/useApi'
import { useEndpointStore } from '~/stores/endpoint'

export interface ProxyNodeView {
  name: string
  type: string
  udp: boolean
  xudp: boolean
  tfo: boolean
  alive?: boolean
  provider: string
  // The member this group directly selects (the kernel's `now`) — ONE hop, not
  // recursively resolved to the leaf (use getNowProxyNodeName for the leaf).
  // undefined for a leaf node. Internalizes the `latency`-as-now alias so the
  // trap field never surfaces on the view.
  selectedNodeName?: string
}

interface ProxyInfo {
  name: string
  alive?: boolean
  udp: boolean
  tfo: boolean
  latencyTestHistory: Record<string, Proxy['history'] | undefined>
  latency: string
  testUrl?: string
  xudp: boolean
  type: string
  provider: string
}

export const useProxiesStore = defineStore('proxies', () => {
  const configStore = useConfigStore()
  const connectionsStore = useConnectionsStore()
  const endpointStore = useEndpointStore()

  // State
  const proxies = ref<ProxyWithProvider[]>([])
  const proxyProviders = ref<
    (ProxyProvider & { proxies: ProxyNodeWithProvider[] })[]
  >([])
  const latencyMap = ref<Record<string, Record<string, number> | undefined>>({})
  const proxyNodeMap = ref<Record<string, ProxyInfo>>({})

  // Mihomo's group history does not identify which selection produced it.
  // Keep interactive group probes separate from member readings and scoped
  // to the selection chain that the dashboard observed when probing.
  const groupProbes = shallowReactive<
    Record<
      string,
      {
        selection: string
        history: Record<string, Proxy['history']>
      }
    >
  >({})

  // Loading states
  const proxyLatencyTestingMap = ref<Record<string, boolean>>({})
  const proxyGroupLatencyTestingMap = ref<Record<string, boolean>>({})
  const proxyProviderLatencyTestingMap = ref<Record<string, boolean>>({})
  const updatingMap = ref<Record<string, boolean>>({})
  const isAllProviderUpdating = ref(false)
  // True once the first fetchProxies has settled (success or failure) — gates
  // the proxies page's skeleton / empty state so the toolbar no longer floats
  // over a blank void before the first load resolves.
  const proxiesLoaded = ref(false)

  // Collapsed map for UI state
  const collapsedMap = useLocalStorage<Record<string, boolean>>(
    'collapsedMap',
    {},
  )

  // Helper: Get latency from proxy
  const getLatencyFromProxy = (
    proxy: Pick<Proxy, 'extra' | 'history' | 'testUrl'>,
  ) => {
    const extra = (proxy.extra || {}) as Record<
      string,
      { history?: Proxy['history'] }
    >

    const result = Object.keys(extra).reduce(
      (acc, testUrl) => {
        const data = extra[testUrl]
        const delay =
          data?.history?.at(-1)?.delay ??
          configStore.latencyQualityMap.NOT_CONNECTED

        acc.allTestUrlLatency[testUrl] = delay
        acc.allTestUrlLatencyHistory[testUrl] = data?.history

        return acc
      },
      {
        allTestUrlLatency: {} as Record<string, number>,
        allTestUrlLatencyHistory: {} as Record<
          string,
          Proxy['history'] | undefined
        >,
      },
    )

    // Generic history has a known target only when the core supplies testUrl.
    // Never attribute an unrelated provider result to the dashboard URL.
    const testUrl = proxy.testUrl
    if (
      testUrl &&
      !latencyTestExpectedStatus(testUrl) &&
      !(testUrl in result.allTestUrlLatency)
    ) {
      result.allTestUrlLatency[testUrl] =
        proxy.history?.at(-1)?.delay ??
        configStore.latencyQualityMap.NOT_CONNECTED
      result.allTestUrlLatencyHistory[testUrl] = proxy.history
    }

    return result
  }

  const normalizeLatencyTestUrl = (testUrl: string | null) =>
    configStore.resolveLatencyTestUrl(testUrl)

  const replaceNodeLatency = (
    nodeName: string,
    finalTestUrl: string,
    delay: number,
  ) => {
    latencyMap.value = {
      ...latencyMap.value,
      [nodeName]: {
        ...(latencyMap.value[nodeName] || {}),
        [finalTestUrl]: delay,
      },
    }
  }

  // Cap matches the clash core's per-test-url history bound so the UI bar
  // stays bounded between server fetches.
  const LATENCY_HISTORY_MAX = 10

  const appendLatencyHistoryEntry = (
    nodeName: string,
    finalTestUrl: string,
    delay: number,
  ) => {
    const existingNode = proxyNodeMap.value[nodeName]
    const previousHistories = existingNode?.latencyTestHistory ?? {}
    const previousEntries = previousHistories[finalTestUrl] ?? []
    const entry = { time: new Date().toISOString(), delay }
    const nextEntries = [...previousEntries, entry].slice(-LATENCY_HISTORY_MAX)

    const nextNode: ProxyInfo = existingNode
      ? {
          ...existingNode,
          latencyTestHistory: {
            ...previousHistories,
            [finalTestUrl]: nextEntries,
          },
        }
      : {
          name: nodeName,
          alive: undefined,
          udp: false,
          tfo: false,
          xudp: false,
          type: '',
          latency: '',
          provider: '',
          latencyTestHistory: { [finalTestUrl]: nextEntries },
        }

    proxyNodeMap.value = { ...proxyNodeMap.value, [nodeName]: nextNode }
  }

  const clearLatencyTestStateForNodes = (
    nodeNames: string[],
    testUrl: string | null,
  ) => {
    const finalTestUrl = normalizeLatencyTestUrl(testUrl)
    const nodeSet = new Set(
      nodeNames
        .map((name) => getNowProxyNodeName(name))
        .filter((name): name is string => !!name),
    )

    nodeSet.forEach((nodeName) => {
      replaceNodeLatency(
        nodeName,
        finalTestUrl,
        configStore.latencyQualityMap.NOT_CONNECTED,
      )
    })
  }

  const clearLatencyTestStateForGroup = (
    groupName: string,
    testUrl: string | null = null,
  ) => {
    const currentProxyGroup = proxies.value.find(
      (item) => item.name === groupName,
    )
    clearLatencyTestStateForNodes(
      currentProxyGroup?.all ?? [groupName],
      testUrl || currentProxyGroup?.testUrl || null,
    )
  }

  const recordLatencyTestResult = (
    nodeName: string,
    testUrl: string | null,
    delay: number,
  ) => {
    const resolvedNodeName = getNowProxyNodeName(nodeName)
    const finalTestUrl = normalizeLatencyTestUrl(testUrl)
    const resultDelay = Number.isFinite(delay)
      ? delay
      : configStore.latencyQualityMap.NOT_CONNECTED

    replaceNodeLatency(resolvedNodeName, finalTestUrl, resultDelay)
  }

  const recordLatencyTestResults = (
    results: Record<string, number>,
    testUrl: string | null,
  ) => {
    Object.entries(results).forEach(([nodeName, delay]) => {
      recordLatencyTestResult(nodeName, testUrl, delay)
    })
  }

  // Set proxies info
  const setProxiesInfo = (
    proxyList: (ProxyWithProvider | ProxyNodeWithProvider)[],
  ) => {
    const newProxyNodeMap = { ...proxyNodeMap.value }
    const newLatencyMap = { ...latencyMap.value }

    proxyList.forEach((proxy) => {
      const { allTestUrlLatency, allTestUrlLatencyHistory } =
        getLatencyFromProxy(proxy)

      const { udp, xudp, type, now, name, tfo, testUrl, provider = '' } = proxy
      const alive = 'alive' in proxy ? proxy.alive : undefined

      newProxyNodeMap[proxy.name] = {
        alive,
        udp,
        xudp,
        type,
        latency: now,
        testUrl,
        latencyTestHistory: allTestUrlLatencyHistory,
        name,
        tfo,
        provider,
      }

      newLatencyMap[proxy.name] = allTestUrlLatency
    })

    proxyNodeMap.value = newProxyNodeMap
    latencyMap.value = newLatencyMap
    for (const [name, probe] of Object.entries(groupProbes)) {
      if (
        !isGroupProbeTarget(name) ||
        probe.selection !== groupSelection(name)
      ) {
        delete groupProbes[name]
      }
    }
  }

  // Fetch proxies
  let proxyFetchSequence = 0
  let appliedProxyFetch = 0
  const fetchProxiesImpl = async () => {
    const endpoint = endpointStore.currentEndpoint
    const sequence = ++proxyFetchSequence
    const [{ providers }, { proxies: proxiesData }] = await Promise.all([
      fetchProxyProvidersAPI(),
      fetchProxiesAPI(),
    ])

    const proxiesWithTestUrl = Object.values(proxiesData).map((proxy) => {
      if (!proxy.all?.length) return proxy
      // Two proxy-providers can each contribute a member of the same name, so
      // mihomo lists it twice in `all`. Every API (select / latency / `now`) is
      // name-keyed, so the duplicate is indistinguishable — keeping it lights up
      // two rows for one selection. Collapse to the first occurrence.
      const all = [...new Set(proxy.all)]
      if (!proxy.testUrl) {
        const { testUrl, timeout } = providers?.[proxy.name] || {}
        return { ...proxy, all, testUrl, timeout }
      }
      return { ...proxy, all }
    })

    const sortIndex = [...(proxiesData.GLOBAL?.all ?? []), 'GLOBAL']
    const sortedProxies = Object.values(proxiesWithTestUrl)
      .filter((proxy) => proxy.all?.length)
      .sort(
        (prev, next) =>
          sortIndex.indexOf(prev.name) - sortIndex.indexOf(next.name),
      )

    const sortedProviders = Object.values(providers).filter(
      (provider) =>
        provider.name !== 'default' && provider.vehicleType !== 'Compatible',
    )

    const allProxies = [
      ...proxiesWithTestUrl,
      ...sortedProviders.flatMap((provider) =>
        provider.proxies
          .filter((proxy) => !(proxy.name in proxiesData))
          .map((proxy) => ({ ...proxy, provider: provider.name })),
      ),
    ]

    if (
      endpoint === endpointStore.currentEndpoint &&
      sequence > appliedProxyFetch
    ) {
      appliedProxyFetch = sequence
      proxies.value = sortedProxies
      proxyProviders.value = sortedProviders as typeof proxyProviders.value
      setProxiesInfo(allProxies)
    }
    return allProxies
  }

  // Flip the loaded flag once the first attempt settles (success OR failure) so
  // the page can show a skeleton / empty state instead of a blank void. The
  // rejection still propagates to callers exactly as before.
  const fetchProxies = async () => {
    try {
      await fetchProxiesImpl()
    } finally {
      proxiesLoaded.value = true
    }
  }

  // Close active connections currently routed through a group so a selection
  // change (manual pick or unpin) takes effect immediately instead of waiting
  // for the existing connections to die naturally. No-op unless the user opted
  // into autoCloseConns.
  const closeConnectionsThroughGroup = async (groupName: string) => {
    if (!configStore.autoCloseConns) return

    const activeConns = connectionsStore.restructRawMsgToConnection(
      connectionsStore.latestConnectionMsg?.connections ?? [],
      [],
    )
    if (activeConns.length === 0) return

    const closePromises = activeConns
      .filter(({ chains }) => chains.includes(groupName))
      .map(({ id }) => closeSingleConnectionAPI(id))
    await Promise.allSettled(closePromises)
  }

  // Close every active connection so a routing change that affects the whole
  // session — switching running mode (rule/global/direct) or activating a
  // different profile — takes effect immediately instead of waiting for the
  // existing connections to die naturally. Unlike closeConnectionsThroughGroup,
  // a mode/profile switch can re-route any connection regardless of which group
  // it currently flows through, so we close all of them. No-op unless the user
  // opted into autoCloseConns.
  const closeAllConnections = async () => {
    if (!configStore.autoCloseConns) return

    await closeAllConnectionsAPI()
  }

  const selectionRequests = new Map<string, Promise<void>>()
  const changeGroupSelection = (groupName: string, proxyName?: string) => {
    const endpoint = endpointStore.currentEndpoint
    const key = JSON.stringify([endpoint?.id, groupName])
    const previous = selectionRequests.get(key) ?? Promise.resolve()
    const pending: Promise<void> = previous
      .catch(() => {})
      .then(async () => {
        if (endpoint !== endpointStore.currentEndpoint) return
        if (proxyName === undefined) {
          await unfixProxyInGroupAPI(groupName)
        } else {
          await selectProxyInGroupAPI(groupName, proxyName)
        }
        if (endpoint !== endpointStore.currentEndpoint) return

        // Any snapshot already in flight may contain the previous selection.
        appliedProxyFetch = proxyFetchSequence
        const group = proxies.value.find((item) => item.name === groupName)
        if (
          proxyName !== undefined &&
          group?.type.toLowerCase() === 'selector'
        ) {
          group.now = proxyName
          const node = proxyNodeMap.value[groupName]
          if (node) node.latency = proxyName
        }
        // Automatic groups may pick a different active node from the pinned one.
        void fetchProxies().catch(() => {})
        void closeConnectionsThroughGroup(groupName).catch(() => {})
      })
      .finally(() => {
        if (selectionRequests.get(key) === pending) {
          selectionRequests.delete(key)
        }
      })
    selectionRequests.set(key, pending)
    return pending
  }

  const selectProxyInGroup = (proxy: Proxy, proxyName: string) =>
    changeGroupSelection(proxy.name, proxyName)

  // Clear a manual pin on an automatic group (url-test/fallback/load-balance),
  // restoring automatic selection.
  const unfixProxyInGroup = (groupName: string) =>
    changeGroupSelection(groupName)

  const isGroupProbeTarget = (name: string) => {
    const node = proxyNodeMap.value[name]
    return (
      !!node &&
      (!!node.latency ||
        ['selector', 'urltest', 'fallback', 'loadbalance', 'relay'].includes(
          node.type.toLowerCase(),
        ))
    )
  }

  const groupSelection = (name: string) => {
    const chain = []
    const visited = new Set<string>()
    let current = name
    while (current && !visited.has(current)) {
      visited.add(current)
      chain.push(current)
      const node = proxyNodeMap.value[current]
      // LoadBalance has no stable selected member.
      if (!node || node.type.toLowerCase() === 'loadbalance') break
      current = node.latency
    }
    return JSON.stringify(chain)
  }

  const groupProbeHistory = (name: string, testUrl: string) => {
    const probe = groupProbes[name]
    return probe?.selection === groupSelection(name)
      ? (probe.history[testUrl] ?? [])
      : []
  }

  // Get now proxy node name (recursive)
  const getNowProxyNodeName = (name: string): string => {
    let node: ProxyInfo | undefined = proxyNodeMap.value[name]

    if (!name || !node) return name

    const visited = new Set<string>()
    while (node && node.latency && node.latency !== node.name) {
      if (node.type.toLowerCase() === 'loadbalance' || visited.has(node.name))
        return node.name
      visited.add(node.name)
      const nextNode: ProxyInfo | undefined = proxyNodeMap.value[node.latency]
      if (!nextNode) return node.name
      node = nextNode
    }

    return node?.name ?? name
  }

  const automaticProbeUrl = (name: string) => {
    const visited = new Set<string>()
    let current = name
    while (current && !visited.has(current)) {
      visited.add(current)
      const node = proxyNodeMap.value[current]
      const type = node?.type.toLowerCase()
      if (type === 'urltest') return node?.testUrl
      if (type !== 'selector') break
      current = node?.latency ?? ''
    }
  }

  const resolveProxyLatencyTestUrl = (name: string, testUrl: string | null) =>
    normalizeLatencyTestUrl(automaticProbeUrl(name) || testUrl)

  const getGroupLatencyHistory = (name: string, testUrl: string) => {
    const manualHistory = groupProbeHistory(name, testUrl)
    if (automaticProbeUrl(name) !== testUrl) return manualHistory

    const selected = getNowProxyNodeName(name)
    if (selected === name || isGroupProbeTarget(selected)) return manualHistory

    const automaticHistory =
      proxyNodeMap.value[selected]?.latencyTestHistory[testUrl]
    const latestAutomatic = automaticHistory?.at(-1)
    if (!automaticHistory || !latestAutomatic) return manualHistory
    const latestManual = manualHistory.at(-1)
    if (
      latestManual &&
      Date.parse(latestManual.time) >= Date.parse(latestAutomatic.time)
    ) {
      return manualHistory
    }
    return automaticHistory
  }

  // Get latency by name
  const getLatencyByName = (name: string, testUrl: string | null) => {
    const finalTestUrl = resolveProxyLatencyTestUrl(name, testUrl)
    if (isGroupProbeTarget(name)) {
      return (
        getGroupLatencyHistory(name, finalTestUrl).at(-1)?.delay ??
        configStore.latencyQualityMap.NOT_CONNECTED
      )
    }
    const nowName = getNowProxyNodeName(name)

    // Zero is a failed probe, not permission to reuse another target's result.
    return (
      latencyMap.value[nowName]?.[finalTestUrl] ??
      latencyMap.value[name]?.[finalTestUrl] ??
      configStore.latencyQualityMap.NOT_CONNECTED
    )
  }

  // Get latency history by name
  const getLatencyHistoryByName = (name: string, testUrl: string | null) => {
    const finalTestUrl = resolveProxyLatencyTestUrl(name, testUrl)
    if (isGroupProbeTarget(name)) return getGroupLatencyHistory(name, finalTestUrl)
    const nowProxyNodeName = getNowProxyNodeName(name)
    const nowHistories =
      proxyNodeMap.value[nowProxyNodeName]?.latencyTestHistory || {}
    const proxyHistories = proxyNodeMap.value[name]?.latencyTestHistory || {}

    return nowHistories[finalTestUrl] ?? proxyHistories[finalTestUrl] ?? []
  }

  // Check if proxy is a group
  const isProxyGroup = (name: string) => {
    const proxyNode = proxyNodeMap.value[name]
    if (!proxyNode) return false

    return (
      ['direct', 'reject', 'loadbalance'].includes(
        proxyNode.type.toLowerCase(),
      ) || !!proxyNode.latency
    )
  }

  // Honest, caller-facing projection of a node. Resolves the kernel's
  // `latency`-as-now alias into selectedNodeName so callers never see the trap.
  const getNode = (name: string): ProxyNodeView | undefined => {
    const info = proxyNodeMap.value[name]
    if (!info) return undefined

    const selectedNodeName =
      info.latency && info.latency !== info.name ? info.latency : undefined

    return {
      name: info.name,
      type: info.type,
      udp: info.udp,
      xudp: info.xudp,
      tfo: info.tfo,
      alive: info.alive,
      provider: info.provider,
      selectedNodeName,
    }
  }

  const aliveNodeNames = (names: string[], testUrl?: string | null): string[] =>
    names.filter((name) =>
      testUrl === undefined
        ? proxyNodeMap.value[name]?.alive === true
        : getLatencyByName(name, testUrl) > 0,
    )

  const nodeNames = (): string[] => Object.keys(proxyNodeMap.value)

  // Consolidated per-node "is a latency test running" flag: the node's own
  // test, its provider's batch test, or its group's batch test. Each caller
  // passes only the context it has (a leaf row has no groupName), preserving
  // its current OR-arity.
  const isTesting = (
    name: string,
    opts: { providerName?: string; groupName?: string } = {},
  ): boolean =>
    proxyLatencyTestingMap.value[name] ||
    (opts.providerName
      ? proxyProviderLatencyTestingMap.value[opts.providerName] || false
      : false) ||
    (opts.groupName
      ? proxyGroupLatencyTestingMap.value[opts.groupName] || false
      : false) ||
    false

  // Test-only seam: the maps are no longer exported, so specs seed through here
  // instead of assigning store.proxyNodeMap / store.latencyMap directly.
  const __seed = (partial: {
    nodes?: Record<string, ProxyInfo>
    latency?: Record<string, Record<string, number>>
  }) => {
    if (partial.nodes) proxyNodeMap.value = partial.nodes
    if (partial.latency) latencyMap.value = partial.latency
  }

  const refreshKernelProbeResults = async (names: string[], url: string) => {
    const snapshot = await fetchProxiesImpl()
    const nodeNames = new Set(names.map(getNowProxyNodeName))
    const results: Record<string, number> = {}
    for (const node of snapshot) {
      if (!nodeNames.has(node.name)) continue
      const { allTestUrlLatencyHistory } = getLatencyFromProxy(node)
      const latest = allTestUrlLatencyHistory[url]?.at(-1)
      if (latest) results[node.name] = latest.delay
    }
    return results
  }

  const LATENCY_BATCH_SIZE = 10

  const testMembersAtUrl = async (
    names: string[],
    url: string,
    timeout: number,
  ) => {
    const results: Record<string, number> = {}
    for (let i = 0; i < names.length; i += LATENCY_BATCH_SIZE) {
      const batch = names.slice(i, i + LATENCY_BATCH_SIZE)
      await Promise.all(
        batch.map(async (name) => {
          const nodeName = getNowProxyNodeName(name)
          const provider = proxyNodeMap.value[nodeName]?.provider ?? ''
          try {
            const { delay } = await proxyLatencyTestAPI(
              nodeName,
              provider,
              url,
              timeout,
            )
            results[nodeName] = delay
          } catch {
            results[nodeName] = configStore.latencyQualityMap.NOT_CONNECTED
          }
        }),
      )
    }
    return results
  }

  // Proxy latency test
  const proxyLatencyTest = async (
    proxyName: string,
    provider: string,
    testUrl: string | null,
    timeout: number | null,
  ) => {
    const nodeName = proxyName
    const finalTestUrl = resolveProxyLatencyTestUrl(nodeName, testUrl)
    const group = isGroupProbeTarget(nodeName)
    if (group && proxyLatencyTestingMap.value[nodeName]) return
    const selection = group ? groupSelection(nodeName) : undefined
    let probe = groupProbes[nodeName]
    if (selection !== undefined && probe?.selection !== selection) {
      probe = { selection, history: {} }
      groupProbes[nodeName] = probe
    }
    const recordGroupProbe = (delay: number) => {
      if (
        !probe ||
        groupProbes[nodeName] !== probe ||
        selection !== groupSelection(nodeName)
      )
        return
      const history = [
        ...(probe.history[finalTestUrl] ?? []),
        {
          time: new Date().toISOString(),
          delay,
        },
      ].slice(-LATENCY_HISTORY_MAX)
      groupProbes[nodeName] = {
        ...probe,
        history: { ...probe.history, [finalTestUrl]: history },
      }
    }
    const nodeRecommendationStore = useNodeRecommendationStore()
    // Keep the previous value while the spinner is visible. A failed result
    // replaces it when the test finishes.
    proxyLatencyTestingMap.value[nodeName] = true

    try {
      const { delay } = await proxyLatencyTestAPI(
        nodeName,
        group ? '' : provider,
        finalTestUrl,
        timeout ?? configStore.latencyTestTimeoutDuration,
      )

      if (group) {
        recordGroupProbe(delay)
        return
      }
      let displayedDelay: number | undefined = delay
      if (latencyTestExpectedStatus(finalTestUrl)) {
        const results = await refreshKernelProbeResults([nodeName], finalTestUrl)
        displayedDelay = results[nodeName]
      } else {
        recordLatencyTestResult(nodeName, finalTestUrl, delay)
        appendLatencyHistoryEntry(nodeName, finalTestUrl, delay)
      }
      if (displayedDelay === undefined) return
      nodeRecommendationStore.recordTestResult(
        nodeName,
        displayedDelay > 0 ? displayedDelay : null,
        displayedDelay > 0,
      )
    } catch {
      if (group) {
        recordGroupProbe(configStore.latencyQualityMap.NOT_CONNECTED)
        return
      }
      recordLatencyTestResult(
        nodeName,
        finalTestUrl,
        configStore.latencyQualityMap.NOT_CONNECTED,
      )
      appendLatencyHistoryEntry(
        nodeName,
        finalTestUrl,
        configStore.latencyQualityMap.NOT_CONNECTED,
      )
      nodeRecommendationStore.recordTestResult(nodeName, null, false)
    } finally {
      proxyLatencyTestingMap.value[nodeName] = false
    }
  }

  // Proxy group latency test
  const proxyGroupLatencyTest = async (proxyGroupName: string) => {
    const nodeRecommendationStore = useNodeRecommendationStore()
    proxyGroupLatencyTestingMap.value[proxyGroupName] = true

    const currentProxyGroup = proxies.value.find(
      (item) => item.name === proxyGroupName,
    )
    const finalTestUrl = configStore.resolveLatencyTestUrl(
      currentProxyGroup?.testUrl,
    )
    const memberNames = currentProxyGroup?.all ?? [proxyGroupName]

    try {
      const coreUrl = currentProxyGroup?.testUrl
      const panelOverridesCoreUrl =
        currentProxyGroup?.type.toLowerCase() === 'urltest' &&
        !!coreUrl &&
        coreUrl !== finalTestUrl &&
        Boolean(
          latencyTestExpectedStatus(coreUrl) ||
            latencyTestExpectedStatus(finalTestUrl),
        )
      const timeout =
        currentProxyGroup?.timeout ?? configStore.latencyTestTimeoutDuration
      // Mihomo's URLTest group endpoint always probes the group's own URL.
      const results = panelOverridesCoreUrl
        ? await testMembersAtUrl(memberNames, finalTestUrl, timeout)
        : await proxyGroupLatencyTestAPI(proxyGroupName, finalTestUrl, timeout)
      if (latencyTestExpectedStatus(finalTestUrl)) {
        const verified = await refreshKernelProbeResults(
          memberNames,
          finalTestUrl,
        )
        nodeRecommendationStore.recordBatchResults(verified)
      } else {
        await fetchProxies()
        recordLatencyTestResults(results, finalTestUrl)
        nodeRecommendationStore.recordBatchResults(results)
      }
    } catch {
      clearLatencyTestStateForNodes(memberNames, finalTestUrl)
      const failedDelay = configStore.latencyQualityMap.NOT_CONNECTED
      const failedResults: Record<string, number> = {}
      for (const memberName of memberNames) {
        const resolved = getNowProxyNodeName(memberName)
        if (!resolved) continue
        failedResults[resolved] = failedDelay
        appendLatencyHistoryEntry(resolved, finalTestUrl, failedDelay)
      }
      nodeRecommendationStore.recordBatchResults(failedResults)
    } finally {
      proxyGroupLatencyTestingMap.value[proxyGroupName] = false
    }
  }

  // Update provider
  const updateProviderByProviderName = async (providerName: string) => {
    updatingMap.value[providerName] = true

    try {
      await updateProxyProviderAPI(providerName)
    } catch {
      /* empty */
    }

    try {
      await fetchProxies()
    } finally {
      updatingMap.value[providerName] = false
    }
  }

  // Update all providers
  const updateAllProvider = async () => {
    isAllProviderUpdating.value = true

    try {
      await Promise.allSettled(
        proxyProviders.value.map((provider) =>
          updateProxyProviderAPI(provider.name),
        ),
      )
      await fetchProxies()
    } finally {
      isAllProviderUpdating.value = false
    }
  }

  // Proxy provider latency test
  const proxyProviderLatencyTest = async (providerName: string) => {
    const nodeRecommendationStore = useNodeRecommendationStore()
    proxyProviderLatencyTestingMap.value[providerName] = true

    const provider = proxyProviders.value.find(
      (item) => item.name === providerName,
    )
    const finalTestUrl = configStore.resolveLatencyTestUrl(provider?.testUrl)
    const timeout = provider?.timeout ?? configStore.latencyTestTimeoutDuration
    const memberNames = provider?.proxies.map((proxy) => proxy.name) ?? []
    const results: Record<string, number> = {}
    const verifyWithKernel = Boolean(latencyTestExpectedStatus(finalTestUrl))

    try {
      for (let i = 0; i < memberNames.length; i += LATENCY_BATCH_SIZE) {
        const batch = memberNames.slice(i, i + LATENCY_BATCH_SIZE)
        await Promise.all(
          batch.map(async (memberName) => {
            const nodeName = getNowProxyNodeName(memberName)
            try {
              const { delay } = await proxyLatencyTestAPI(
                nodeName,
                providerName,
                finalTestUrl,
                timeout,
              )
              if (verifyWithKernel) return
              results[nodeName] = delay
              recordLatencyTestResult(nodeName, finalTestUrl, delay)
              appendLatencyHistoryEntry(nodeName, finalTestUrl, delay)
              nodeRecommendationStore.recordTestResult(
                nodeName,
                delay > 0 ? delay : null,
                delay > 0,
              )
            } catch {
              const failedDelay = configStore.latencyQualityMap.NOT_CONNECTED
              results[nodeName] = failedDelay
              recordLatencyTestResult(nodeName, finalTestUrl, failedDelay)
              appendLatencyHistoryEntry(nodeName, finalTestUrl, failedDelay)
              nodeRecommendationStore.recordTestResult(nodeName, null, false)
            }
          }),
        )
      }

      try {
        if (verifyWithKernel) {
          Object.assign(
            results,
            await refreshKernelProbeResults(memberNames, finalTestUrl),
          )
        } else {
          await fetchProxies()
        }
      } catch {
        if (verifyWithKernel) {
          clearLatencyTestStateForNodes(memberNames, finalTestUrl)
        }
      }
      nodeRecommendationStore.recordBatchResults(results)
    } finally {
      proxyProviderLatencyTestingMap.value[providerName] = false
    }
  }

  return {
    proxies,
    proxyProviders,
    proxiesLoaded,
    proxyLatencyTestingMap,
    proxyGroupLatencyTestingMap,
    proxyProviderLatencyTestingMap,
    updatingMap,
    isAllProviderUpdating,
    collapsedMap,
    fetchProxies,
    closeAllConnections,
    selectProxyInGroup,
    unfixProxyInGroup,
    getNowProxyNodeName,
    getNode,
    aliveNodeNames,
    nodeNames,
    isTesting,
    __seed,
    getLatencyByName,
    getLatencyHistoryByName,
    resolveProxyLatencyTestUrl,
    clearLatencyTestStateForNodes,
    clearLatencyTestStateForGroup,
    recordLatencyTestResult,
    recordLatencyTestResults,
    isProxyGroup,
    proxyLatencyTest,
    proxyGroupLatencyTest,
    updateProviderByProviderName,
    updateAllProvider,
    proxyProviderLatencyTest,
  }
})

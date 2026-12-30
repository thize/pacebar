import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  loadRefreshBackoffsMock: vi.fn(),
  saveRefreshBackoffsMock: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: state.invokeMock,
  isTauri: () => true,
}))

vi.mock("@/lib/refresh-backoff-store", () => ({
  loadRefreshBackoffs: state.loadRefreshBackoffsMock,
  saveRefreshBackoffs: state.saveRefreshBackoffsMock,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    state.listeners.set(name, handler)
    return () => state.listeners.delete(name)
  },
}))

vi.mock("@/lib/settings", () => ({
  DEFAULT_PACE_THRESHOLDS: { healthy: 95, closeToLimit: 100 },
  getEnabledPluginIds: (settings: { order: string[]; disabled: string[] }) =>
    settings.order.filter((id) => !settings.disabled.includes(id)),
}))

import { useProbe } from "@/hooks/app/use-probe"
import { buildWidgetRows } from "@/lib/widget-rows"
import { formatUsageText } from "@/lib/widget-format"

const NOW = 1_700_000_000_000
const MIN = 60_000

const cached = (providerId: string, fetchedAt?: number) => ({
  providerId,
  displayName: providerId,
  iconUrl: "icon",
  lines: [{ type: "text", label: "Session", value: "1" }],
  ...(fetchedAt === undefined ? {} : { fetchedAt }),
})

describe("useProbe", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    state.invokeMock.mockReset()
    state.loadRefreshBackoffsMock.mockReset().mockResolvedValue({})
    state.saveRefreshBackoffsMock.mockReset().mockResolvedValue(undefined)
    state.listeners.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function setup() {
    return renderHook(() =>
      useProbe({ pluginSettings: { order: ["claude", "codex", "cursor"], disabled: [] } })
    )
  }

  it("replaces a stale weekly zero in the widget on the next automatic pass after a lost result", async () => {
    const id = "codex@a"
    const pluginSettings = { order: [id, "codex@b", "claude"], disabled: [] }
    const week = 7 * 24 * 60 * MIN
    const weekly = (used: number) => ({
      ...cached(id),
      lines: [{ type: "progress", label: "Weekly", used, limit: 100, format: { kind: "percent" },
        periodDurationMs: week, resetsAt: new Date(NOW + week * 0.88).toISOString() }],
    })
    state.invokeMock.mockResolvedValueOnce([{ ...weekly(0), fetchedAt: NOW - 20 * 60 * MIN }])
      .mockImplementation(async (_, args) => args)
    const { result } = renderHook(() => useProbe({ pluginSettings }))
    const widget = () => {
      const [row] = buildWidgetRows({
        pluginSettings, pluginStates: result.current.pluginStates,
        pluginsMeta: [{ id, name: "ChatGPT", iconUrl: "", brandColor: "#74AA9C",
          lines: [{ type: "progress", label: "Weekly", scope: "overview" }], primaryCandidates: ["Weekly"] }],
      })
      return formatUsageText(row.fraction!, row.expectedFraction)
    }
    await act(async () => {
      await result.current.hydrateProbeState()
      result.current.handleRefreshAll()
    })
    const { batchId } = state.invokeMock.mock.calls[1][1]
    act(() => {
      for (const other of ["codex@b", "claude"]) {
        state.listeners.get("probe:result")!({ payload: { batchId, output: cached(other) } })
      }
      state.listeners.get("probe:batch-complete")!({ payload: { batchId } })
    })
    expect(widget()).toBe("0%/12%")
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * MIN) })
    const next = state.invokeMock.mock.calls[2][1]
    expect(next.pluginIds).toContain(id)
    act(() => {
      state.listeners.get("probe:result")!({ payload: { batchId: next.batchId, output: weekly(17) } })
      state.listeners.get("probe:result")!({ payload: { batchId, output: weekly(0) } })
    })
    expect(widget()).toBe("17%/12%")
    expect(result.current.pluginStates[id]).toMatchObject({ loading: false, error: null })
  })

  it("releases only unanswered accounts when a batch ends and lets them retry manually", async () => {
    state.invokeMock.mockResolvedValueOnce([cached("codex", NOW - 10 * MIN)])
      .mockImplementation(async (_, args) => args)
    const { result } = setup()
    await act(async () => {
      await result.current.hydrateProbeState()
      result.current.handleRefreshAll()
    })
    const { batchId } = state.invokeMock.mock.calls[1][1]
    act(() => {
      state.listeners.get("probe:result")!({ payload: { batchId, output: cached("claude") } })
      state.listeners.get("probe:batch-complete")!({ payload: { batchId } })
    })

    expect(result.current.pluginStates.claude).toMatchObject({ loading: false, error: null, lastUpdatedAt: NOW })
    expect(result.current.pluginStates.codex).toMatchObject({
      loading: false, error: expect.any(String), lastUpdatedAt: NOW - 10 * MIN,
      data: { lines: [{ value: "1" }] },
    })
    await act(async () => result.current.handleRetryPlugin("codex"))
    expect(state.invokeMock).toHaveBeenLastCalledWith("start_probe_batch", expect.objectContaining({ pluginIds: ["codex"] }))
  })

  it("retries automatically even when the command never replies and ignores late results", async () => {
    state.invokeMock.mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementation(async (_, args) => args)
    const { result } = setup()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * MIN) })
    const { batchId } = state.invokeMock.mock.calls[0][1]
    expect(result.current.pluginStates.codex.loading).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(MIN) })
    expect(result.current.pluginStates.codex.loading).toBe(false)

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * MIN) })
    expect(state.invokeMock).toHaveBeenCalledTimes(2)
    act(() => {
      state.listeners.get("probe:result")!({ payload: { batchId, output: cached("codex") } })
    })
    expect(result.current.pluginStates.codex).toMatchObject({ loading: true, data: null })
  })

  it("hydrates cached data and last-success times, then probes only stale or never-fetched providers", async () => {
    state.invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_cached_probe_outputs") {
        return [
          cached("claude", NOW - MIN), // fresh
          cached("codex", NOW - 10 * MIN), // stale
        ]
      }
      throw new Error(`Unexpected command: ${command}`)
    })
    const { result } = setup()

    await act(async () => {
      await result.current.hydrateProbeState()
    })

    expect(result.current.pluginStates.claude.lastUpdatedAt).toBe(NOW - MIN)
    expect(result.current.pluginStates.claude.data).not.toBeNull()
    expect(result.current.pluginStates.codex.lastUpdatedAt).toBe(NOW - 10 * MIN)
    expect(result.current.selectDueProviders(["claude", "codex", "cursor"])).toEqual([
      "codex",
      "cursor",
    ])
  })

  it("does not probe a provider that was rate limited before the restart", async () => {
    state.invokeMock.mockResolvedValue([cached("claude", NOW - 20 * MIN)])
    state.loadRefreshBackoffsMock.mockResolvedValue({
      claude: {
        failures: 1,
        retryAt: NOW + 3 * MIN,
        providerAsked: true,
        message: "Claude asked Pacebar to wait. Retrying at 3:45 PM.",
      },
    })
    const { result } = setup()

    await act(async () => {
      await result.current.hydrateProbeState()
    })

    // Stale data, but the provider asked us to wait.
    expect(result.current.selectDueProviders(["claude"])).toEqual([])
    expect(result.current.pluginStates.claude.notice).toContain("asked Pacebar to wait")
    expect(result.current.pluginStates.claude.data).not.toBeNull()

    // Once the retry time passes, it is probed again.
    vi.setSystemTime(NOW + 3 * MIN + 1)
    expect(result.current.selectDueProviders(["claude"])).toEqual(["claude"])
  })

  it("ignores backoffs that expired while the app was closed", async () => {
    state.invokeMock.mockResolvedValue([])
    state.loadRefreshBackoffsMock.mockResolvedValue({
      claude: { failures: 1, retryAt: NOW - 1, providerAsked: true, message: "old" },
    })
    const { result } = setup()

    await act(async () => {
      await result.current.hydrateProbeState()
    })

    expect(result.current.selectDueProviders(["claude"])).toEqual(["claude"])
    expect(result.current.pluginStates.claude).toBeUndefined()
  })

  it("keeps working when the cache or the backoff store cannot be read", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    state.invokeMock.mockRejectedValue(new Error("no cache"))
    state.loadRefreshBackoffsMock.mockRejectedValue(new Error("no store"))
    const { result } = setup()

    await act(async () => {
      await result.current.hydrateProbeState()
    })

    expect(result.current.selectDueProviders(["claude"])).toEqual(["claude"])
    errorSpy.mockRestore()
  })
})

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
  getEnabledPluginIds: (settings: { order: string[]; disabled: string[] }) =>
    settings.order.filter((id) => !settings.disabled.includes(id)),
}))

import { useProbe } from "@/hooks/app/use-probe"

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

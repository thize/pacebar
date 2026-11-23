import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ProvidersTab } from "@/components/providers-tab"
import type { PluginMeta } from "@/lib/plugin-types"
import { makeWidgetTabModel } from "@/test/widget-tab-model"

const state = vi.hoisted(() => ({
  mac: false,
  windows: false,
  stored: {} as Record<string, unknown>,
  saveMock: vi.fn(),
}))

vi.mock("@/lib/platform", async () => ({
  ...(await vi.importActual<typeof import("@/lib/platform")>("@/lib/platform")),
  isMacPlatform: () => state.mac,
  isWindowsPlatform: () => state.windows,
  widgetSurfaceName: () => (state.windows ? "taskbar" : "menu bar"),
}))
vi.mock("@/lib/settings", async () => {
  const actual = await vi.importActual<typeof import("@/lib/settings")>("@/lib/settings")
  return {
    ...actual,
    loadSurfaceOverrides: async (surface: "menuBar" | "dock") => actual.parseSurfaceOverrides(state.stored[surface]),
    saveSurfaceOverrides: state.saveMock,
    loadDockOverlayStyle: async () => "off",
  }
})

const ownProviders = { providers: { providerIds: ["claude"], providerMetrics: {} } }

function progressMeta(id: string, name: string, labels: string[]): PluginMeta {
  return {
    id,
    name,
    iconUrl: `${id}.svg`,
    lines: labels.map((label) => ({ type: "progress" as const, label, scope: "overview" as const })),
    primaryCandidates: labels,
  }
}

/** Account plugins ("<plugin>@<account>"): the only providers this tab lists. */
const accountModel = {
  plugins: [
    { id: "claude@a", name: "Claude", enabled: true },
    { id: "codex@b", name: "ChatGPT", enabled: true },
    { id: "cursor@c", name: "Cursor", enabled: false },
  ],
  pluginsMeta: [
    progressMeta("claude@a", "Claude", ["Session", "Weekly", "Sonnet"]),
    progressMeta("codex@b", "ChatGPT", ["Session", "Weekly"]),
    progressMeta("cursor@c", "Cursor", ["Total Usage"]),
  ],
}

beforeEach(() => {
  state.mac = false
  state.windows = false
  state.stored = {}
  state.saveMock.mockReset().mockResolvedValue(undefined)
})
afterEach(() => cleanup())

function renderTab(overrides: Parameters<typeof makeWidgetTabModel>[0] = {}) {
  const model = makeWidgetTabModel({ ...accountModel, ...overrides })
  const onReorder = vi.fn()
  const onToggle = vi.fn()
  render(<ProvidersTab model={model} onReorder={onReorder} onToggle={onToggle} />)
  return { model, onReorder, onToggle }
}

/** The label of one metric in a provider's row. */
const metricLabel = (rowId: string, text: string) =>
  within(screen.getByTestId(`provider-row-${rowId}`)).getByText(text).closest("label")!
const metricCheckbox = (rowId: string, text: string) => within(metricLabel(rowId, text)).getByRole("checkbox")
const note = () => screen.queryByTestId("override-note")

describe("ProvidersTab", () => {
  it("lists every provider in plugin order, enabled or not", () => {
    renderTab()
    const rows = within(screen.getByTestId("providers-list")).getAllByTestId(/^provider-row-/)
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "provider-row-claude@a",
      "provider-row-codex@b",
      "provider-row-cursor@c",
    ])
    expect(screen.getByRole("switch", { name: "Enable Cursor" })).not.toBeChecked()
  })

  it("a disabled provider shows its row and an unchecked switch, but no widget checkbox", () => {
    renderTab()
    const row = screen.getByTestId("provider-row-cursor@c")
    expect(within(row).getByRole("switch", { name: "Enable Cursor" })).not.toBeChecked()
    expect(within(row).queryByLabelText("Show Cursor in widget")).toBeNull()
  })

  it("hides local-file providers", () => {
    renderTab({
      plugins: [
        { id: "claude@a", name: "Claude", enabled: true },
        { id: "factory", name: "Factory", enabled: true },
      ],
      pluginsMeta: [progressMeta("claude@a", "Claude", ["Session"]), progressMeta("factory", "Factory", ["Tokens"])],
    })
    expect(screen.getByTestId("provider-row-claude@a")).toBeInTheDocument()
    expect(screen.queryByTestId("provider-row-factory")).toBeNull()
  })

  it("shows a hint when there are no accounts", () => {
    renderTab({
      plugins: [{ id: "claude", name: "Claude", enabled: true }],
      pluginsMeta: [progressMeta("claude", "Claude", ["Session"])],
    })
    expect(screen.getByText("No accounts yet. Add one in Accounts.")).toBeInTheDocument()
    expect(screen.queryByTestId("provider-row-claude")).toBeNull()
  })

  it("checks the default metrics of an account provider", () => {
    renderTab()
    expect(metricCheckbox("claude@a", "Session")).toHaveAttribute("aria-checked", "true")
    expect(metricCheckbox("claude@a", "Sonnet")).toHaveAttribute("aria-checked", "false")
  })

  it("saves the full metric array in manifest order when a metric is toggled", async () => {
    const { model } = renderTab({ providerMetrics: { "claude@a": ["Weekly"] } })
    await userEvent.click(metricCheckbox("claude@a", "Sonnet"))
    expect(model.onProviderMetricsChange).toHaveBeenLastCalledWith({ "claude@a": ["Weekly", "Sonnet"] })

    // Props are not re-rendered by the test, so Session is toggled on top of ["Weekly"].
    await userEvent.click(metricCheckbox("claude@a", "Session"))
    expect(model.onProviderMetricsChange).toHaveBeenLastCalledWith({ "claude@a": ["Session", "Weekly"] })
  })

  it("keeps other providers' selections when one provider changes", async () => {
    const { model } = renderTab({ providerMetrics: { "codex@b": ["Weekly"] } })
    await userEvent.click(metricCheckbox("claude@a", "Sonnet"))
    expect(model.onProviderMetricsChange).toHaveBeenLastCalledWith({
      "codex@b": ["Weekly"],
      "claude@a": ["Session", "Weekly", "Sonnet"],
    })
  })

  it("does not save metric changes for a provider hidden from the widget", async () => {
    const { model } = renderTab({ providerIds: ["codex@b"] })
    await userEvent.click(metricCheckbox("claude@a", "Sonnet"))
    expect(model.onProviderMetricsChange).not.toHaveBeenCalled()
  })

  it("toggling a provider saves the shown provider ids in plugin order", async () => {
    const { model } = renderTab({ providerIds: ["codex@b"] })
    await userEvent.click(screen.getByLabelText("Show Claude in widget"))
    expect(model.onProviderIdsChange).toHaveBeenCalledWith(["claude@a", "codex@b"])
  })

  it("lists the metrics of each enabled provider and reports changes", async () => {
    const { model } = renderTab({ providerMetrics: { "claude@a": ["Weekly"] } })
    await userEvent.click(metricCheckbox("claude@a", "Sonnet"))
    expect(model.onProviderMetricsChange).toHaveBeenLastCalledWith({ "claude@a": ["Weekly", "Sonnet"] })
    await userEvent.click(screen.getByLabelText("Show ChatGPT in widget"))
    expect(model.onProviderIdsChange).toHaveBeenLastCalledWith(["claude@a"])
  })

  it("notes which surfaces use their own providers", async () => {
    state.mac = true
    state.stored = { menuBar: ownProviders }
    renderTab()
    await waitFor(() => expect(note()).toHaveTextContent("Menu Bar uses its own providers."))
    state.stored = { menuBar: ownProviders, dock: ownProviders }
    cleanup()
    renderTab()
    await waitFor(() => expect(note()).toHaveTextContent("Dock and Menu Bar use their own providers."))
  })
})

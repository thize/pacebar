import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core"
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { GripVertical } from "lucide-react"
import { ProviderIcon } from "@/components/accounts/provider-icon"
import { Checkbox } from "@/components/ui/checkbox"
import { Switch } from "@/components/ui/switch"
import { getProviderSelection } from "@/components/widget-tab/providers-list"
import { OverrideNote } from "@/components/widget-tab/surface-overrides"
import type { WidgetPluginConfig, WidgetProvidersModel } from "@/components/widget-tab/types"
import type { PluginMeta } from "@/lib/plugin-types"
import { getProviderMetricOptions } from "@/lib/widget-rows"
import { widgetSurfaceName } from "@/lib/platform"
import { cn } from "@/lib/utils"

type Selection = ReturnType<typeof getProviderSelection>

/** Account instances have ids like "claude@<account id>"; plain ids are local-file providers. */
export function isAccountPlugin(plugin: { id: string }): boolean {
  return plugin.id.includes("@")
}

interface ProviderRowProps {
  plugin: WidgetPluginConfig
  meta: PluginMeta
  selection: Selection
  onToggle: (id: string) => void
}

/** One provider: drag handle, on/off in the app, and (when on) whether and how the widget shows it. */
function ProviderRow({ plugin, meta, selection, onToggle }: ProviderRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: plugin.id })
  const isShown = selection.shownProviderIds.has(plugin.id)
  const selected = selection.getSelectedMetrics(plugin.id, meta)
  const options = getProviderMetricOptions(meta)

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn("rounded-md bg-card px-3 py-2 border border-transparent", isDragging && "opacity-50 border-border")}
      data-testid={`provider-row-${plugin.id}`}
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-label={`Reorder ${plugin.name}`}
          className="touch-none cursor-grab active:cursor-grabbing text-muted-foreground hover:text-foreground transition-colors"
          {...attributes}
          {...listeners}
        >
          <GripVertical className="h-4 w-4" />
        </button>
        <ProviderIcon iconUrl={meta.iconUrl} brandColor={meta.brandColor} className="size-4" />
        <span className={cn("flex-1 text-sm", !plugin.enabled && "text-muted-foreground")}>{plugin.name}</span>
        <Switch
          key={`provider-enabled-${plugin.id}-${plugin.enabled}`}
          aria-label={`Enable ${plugin.name}`}
          checked={plugin.enabled}
          onCheckedChange={() => onToggle(plugin.id)}
        />
      </div>
      {plugin.enabled && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1.5 pl-7 text-[13px]">
          <label className="flex items-center gap-2 select-none font-medium">
            <Checkbox
              key={`widget-provider-${plugin.id}-${isShown}`}
              aria-label={`Show ${plugin.name} in widget`}
              checked={isShown}
              onCheckedChange={(checked) => selection.handleProviderToggle(plugin.id, checked === true)}
            />
            Widget
          </label>
          {options.map((label) => (
            <label key={`widget-metric-${plugin.id}-${label}`} className="flex items-center gap-2 select-none">
              <Checkbox
                key={`widget-metric-${plugin.id}-${label}-${selected.has(label)}`}
                checked={selected.has(label)}
                disabled={!isShown}
                onCheckedChange={(checked) => selection.handleMetricToggle(plugin, meta, label, checked === true)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

interface ProvidersTabProps {
  model: WidgetProvidersModel
  onReorder: (orderedIds: string[]) => void
  onToggle: (id: string) => void
}

/** Settings → Providers: turn providers on/off, order them, and pick what the widget shows of each. */
export function ProvidersTab({ model, onReorder, onToggle }: ProvidersTabProps) {
  const { plugins, pluginsMeta } = model
  // Only signed-in accounts ("<plugin>@<account>"); local-file providers are not listed.
  const accountPlugins = plugins.filter(isAccountPlugin)
  const metaById = new Map(pluginsMeta.map((meta) => [meta.id, meta]))
  const selection = getProviderSelection(model)
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    const oldIndex = plugins.findIndex((item) => item.id === active.id)
    const newIndex = plugins.findIndex((item) => item.id === over.id)
    if (oldIndex === -1 || newIndex === -1) return
    onReorder(arrayMove(plugins, oldIndex, newIndex).map((item) => item.id))
  }

  return (
    <section>
      <h3 className="text-lg font-semibold mb-0">Providers</h3>
      <p className="text-sm text-muted-foreground mb-2">
        Your connected accounts. Turn them on or off, drag to reorder, and pick what the {widgetSurfaceName()} widget
        shows
      </p>
      {accountPlugins.length === 0 && (
        <p className="text-sm text-muted-foreground mb-2">No accounts yet. Add one in Accounts.</p>
      )}
      <div className="bg-muted/50 rounded-lg p-1 space-y-1 empty:hidden" data-testid="providers-list">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={accountPlugins.map((p) => p.id)} strategy={verticalListSortingStrategy}>
            {accountPlugins.map((plugin) => {
              const meta = metaById.get(plugin.id)
              if (!meta) throw new Error(`Missing plugin metadata for provider "${plugin.id}"`)
              return <ProviderRow key={plugin.id} plugin={plugin} meta={meta} selection={selection} onToggle={onToggle} />
            })}
          </SortableContext>
        </DndContext>
      </div>
      <OverrideNote part="providers" />
    </section>
  )
}

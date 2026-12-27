import { useCallback, useLayoutEffect, useRef } from "react"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { invoke } from "@tauri-apps/api/core"
import type { PluginOutput } from "@/lib/plugin-types"
import { PROBE_BATCH_TIMEOUT_MS } from "@/lib/refresh-policy"

type ProbeResult = {
  batchId: string
  output: PluginOutput
}

type ProbeBatchComplete = {
  batchId: string
}

type ProbeBatchStarted = {
  batchId: string
  pluginIds: string[]
}

type UseProbeEventsOptions = {
  onResult: (output: PluginOutput) => void
  onBatchComplete: (missingIds: string[]) => void
}

type ActiveBatch = {
  pending: Set<string> | undefined
  timer: ReturnType<typeof setTimeout>
}

export function useProbeEvents(options: UseProbeEventsOptions) {
  const batches = useRef(new Map<string, ActiveBatch>())
  const handlers = useRef(options)
  const listenersReadyRef = useRef<Promise<void> | null>(null)

  useLayoutEffect(() => {
    handlers.current = options
  }, [options])

  const finishBatch = useCallback((batchId: string) => {
    const batch = batches.current.get(batchId)
    if (!batch) return
    clearTimeout(batch.timer)
    batches.current.delete(batchId)
    handlers.current.onBatchComplete(Array.from(batch.pending ?? []))
  }, [])

  useLayoutEffect(() => {
    let cancelled = false
    const unlisteners: UnlistenFn[] = []
    const register = (unlisten: UnlistenFn) => {
      if (cancelled) unlisten()
      else unlisteners.push(unlisten)
    }

    const setup = async () => {
      register(await listen<ProbeResult>("probe:result", (event) => {
        const { batchId, output } = event.payload
        const batch = batches.current.get(batchId)
        if (!batch) return
        if (batch.pending && !batch.pending.delete(output.providerId)) return
        handlers.current.onResult(output)
      }))
      if (cancelled) return
      register(await listen<ProbeBatchComplete>(
        "probe:batch-complete",
        (event) => finishBatch(event.payload.batchId)
      ))
    }

    listenersReadyRef.current = setup()

    return () => {
      cancelled = true
      unlisteners.forEach((unlisten) => unlisten())
      for (const batch of batches.current.values()) clearTimeout(batch.timer)
      batches.current.clear()
      listenersReadyRef.current = null
    }
  }, [finishBatch])

  const startBatch = useCallback(async (pluginIds?: string[]) => {
    // Wait for listeners to be ready before starting the batch
    if (listenersReadyRef.current) {
      await listenersReadyRef.current
    }

    const batchId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `batch-${Date.now()}-${Math.random().toString(16).slice(2)}`

    // Account changes can start a newer probe before an old batch has finished.
    for (const batch of batches.current.values()) {
      for (const id of pluginIds ?? []) batch.pending?.delete(id)
    }
    const timer = setTimeout(() => finishBatch(batchId), PROBE_BATCH_TIMEOUT_MS)
    batches.current.set(batchId, { pending: pluginIds && new Set(pluginIds), timer })
    const args = pluginIds
      ? { batchId, pluginIds }
      : { batchId }
    try {
      const result = await invoke<ProbeBatchStarted>("start_probe_batch", args)
      return result.pluginIds
    } catch (error) {
      clearTimeout(timer)
      if (!batches.current.delete(batchId)) return
      throw error
    }
  }, [finishBatch])

  return { startBatch }
}

import { Data, Predicate } from "effect"
import type { Schema } from "effect"
import { isObject } from "../wire/report.ts"
import type { PrinterState } from "./reduce.ts"

/**
 * Job lifecycle evidence, derived from `gcode_state` changes. Every event carries the task id the printer reported
 * with it, so a caller matches a Start Print by task id rather than by "some job became active".
 *
 * - `JobStarted`: an observed change from not printing to printing, or to another reported task. One start emits one
 *   `JobStarted`: when its report held over the previous job's task id, the task id reported later amends the
 *   lifecycle's `taskId` without a second event.
 * - `JobAdopted`: the first observation after being offline found a job already printing. It is not a start.
 * - `JobRecovered`: the first observation after being offline found a job paused.
 * - `JobEnded`: an observed change from printing to FINISH, FAILED or IDLE. Losing observation is never an end.
 */
export type LifecycleEvent = Data.TaggedEnum<{
  JobStarted: { readonly taskId: string | undefined; readonly gcodeState: string }
  JobAdopted: { readonly taskId: string | undefined; readonly gcodeState: string }
  JobRecovered: { readonly taskId: string | undefined }
  JobPaused: { readonly taskId: string | undefined }
  JobResumed: { readonly taskId: string | undefined }
  JobEnded: { readonly taskId: string | undefined; readonly outcome: "FINISH" | "FAILED" | "IDLE" }
}>

export const { JobStarted, JobAdopted, JobRecovered, JobPaused, JobResumed, JobEnded, $match: match } = Data.taggedEnum<LifecycleEvent>()

/**
 * What the lifecycle remembers. `online` is false until a report in the current epoch carries `gcode_state`, and
 * again once the epoch ends. The last observed state and task survive going offline, so a job that ended while
 * the link was down still ends. `taskReported` says whether a report has carried `task_id` since the current job's
 * first event; until one has, `taskId` may be the previous job's.
 */
export interface Lifecycle {
  readonly online: boolean
  readonly gcodeState: string | undefined
  readonly taskId: string | undefined
  readonly taskReported: boolean
}

export const initial: Lifecycle = { online: false, gcodeState: undefined, taskId: undefined, taskReported: false }

/** Observation was lost. This is not evidence of anything about the job. */
export const goOffline = (lifecycle: Lifecycle): Lifecycle => ({ ...lifecycle, online: false })

const printing = new Set(["PREPARE", "SLICING", "RUNNING"])

const active = (state: string | undefined): boolean => state !== undefined && (printing.has(state) || state === "PAUSE")

const ending = (state: string): state is "FINISH" | "FAILED" | "IDLE" => state === "FINISH" || state === "FAILED" || state === "IDLE"

export interface Step {
  readonly lifecycle: Lifecycle
  readonly events: ReadonlyArray<LifecycleEvent>
}

/**
 * One observed `gcode_state`, with the task id the state holds. `taskReported` says whether this report carried that
 * task id; when it did not, the id may be held over from the previous job.
 */
export const step = (previous: Lifecycle, gcodeState: string, taskId: string | undefined, taskReported = true): Step => {
  const sameTask = previous.taskId === taskId

  // A firmware revision from FINISH to FAILED for the same task is ignored, online or not (proposal rule 4).
  if (previous.gcodeState === "FINISH" && gcodeState === "FAILED" && sameTask) {
    return { lifecycle: { ...previous, online: true }, events: [] }
  }

  const before = previous.gcodeState
  const sameJob = previous.online && active(before) && active(gcodeState)
  const lifecycle: Lifecycle = { online: true, gcodeState, taskId, taskReported: taskReported || (sameJob && sameTask && previous.taskReported) }
  const events: LifecycleEvent[] = []

  if (!previous.online) {
    if (printing.has(gcodeState)) events.push(JobAdopted({ taskId, gcodeState }))
    else if (gcodeState === "PAUSE") events.push(JobRecovered({ taskId }))
    else if (ending(gcodeState) && active(previous.gcodeState) && sameTask) events.push(JobEnded({ taskId, outcome: gcodeState }))

    return { lifecycle, events }
  }

  // The job's first event held over the previous job's task id; this is the job's own id arriving, not a new start.
  const amended = sameJob && !sameTask && !previous.taskReported

  if (printing.has(gcodeState) && (!active(before) || (!sameTask && !amended))) events.push(JobStarted({ taskId, gcodeState }))
  else if (gcodeState === "PAUSE" && before !== undefined && printing.has(before)) events.push(JobPaused({ taskId }))
  else if (gcodeState === "RUNNING" && before === "PAUSE") events.push(JobResumed({ taskId }))
  else if (ending(gcodeState) && active(before)) events.push(JobEnded({ taskId: previous.taskId, outcome: gcodeState }))

  return { lifecycle, events }
}

const carries = (report: Schema.JsonObject, key: string): boolean => isObject(report.print) && report.print[key] !== undefined

/**
 * Steps the lifecycle with `state`, the reduction of `report`, but only when `report` itself carried `gcode_state`.
 * State held over from an earlier report or epoch is not a new observation, whatever its timestamp: under TestClock,
 * or after a reconnect within the same millisecond, a held-over reading has the current time. A report that carries
 * only `task_id` amends an active job whose first event held over the previous job's task id.
 */
export const observe = (previous: Lifecycle, state: PrinterState, report: Schema.JsonObject): Step => {
  const reading = state.execution.gcodeState
  const task = state.job.taskId
  const taskId = Predicate.isTagged(task, "Present") ? task.value : undefined
  const taskReported = carries(report, "task_id") && Predicate.isTagged(task, "Present")

  if (carries(report, "gcode_state") && Predicate.isTagged(reading, "Present")) return step(previous, reading.value, taskId, taskReported)

  if (taskReported && previous.online && active(previous.gcodeState) && !previous.taskReported) {
    return { lifecycle: { ...previous, taskId, taskReported: true }, events: [] }
  }

  return { lifecycle: previous, events: [] }
}

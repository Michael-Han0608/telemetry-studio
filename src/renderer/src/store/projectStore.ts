import { create } from 'zustand'
import type { CrossingAdjustments, CrossingIgnoreSet, ImportResult, LapExclusionSet, TimingLine, SectorTimingSettings, TrackCorner } from '@shared/types'
import { DEFAULT_SECTOR_TIMING, relocateSectorTiming } from '@shared/telemetry/trackTiming'
import { FORMULA1_FONT_ID } from '@shared/render/fonts'
import { crossingReferences, detectLapTiming, DEFAULT_THRESHOLD_METERS, remapCrossingEdits, sameTimingLine } from '@shared/telemetry/laps'

interface ProjectState {
  reference?: import('@shared/project/reference').ReferenceLink
  imported: ImportResult | null
  /** Monotonic identity for a full project/import replacement. Unlike the imported object itself,
   *  this deliberately does not change when "+ Add Clip" extends the current project. */
  projectGeneration: number
  /** Position within the GLOBAL stitched timeline (spans every clip), ms. */
  currentTimeMs: number
  isPlaying: boolean
  /** Shared by every widget that needs lap/sector detection (timer in laps mode, sectorTimer, and
   *  any future widget with the same need) -- set once, used everywhere. */
  startFinish: TimingLine | null
  sectorTiming: SectorTimingSettings
  corners: TrackCorner[]
  setCorners: (corners: TrackCorner[]) => void
  excludedLaps: LapExclusionSet
  /** Start/finish detection radius, meters -- see shared/telemetry/laps.ts's
   *  DEFAULT_THRESHOLD_METERS. Tighten it if the track's own layout passes close to the line at
   *  some OTHER point than the actual line, registering a false lap. Changing it, like changing
   *  startFinish itself, resets crossingAdjustmentsMs/ignoredCrossings below -- both are keyed by a
   *  crossing's position in the RAW detection order, which a different radius can also reshuffle. */
  startFinishRadiusM: number
  /** Manual per-crossing time corrections for startFinish, keyed by crossing index (see
   *  shared/types.ts's CrossingAdjustments) -- corrects the lap-crossing heuristic registering a
   *  crossing a few frames early/late on a particular lap. Reset whenever startFinish changes,
   *  since a different point recomputes a different crossings array where the same index may no
   *  longer refer to the same lap. */
  crossingAdjustmentsMs: CrossingAdjustments
  /** Crossings manually deleted as a false lap detection, keyed the same way (and reset the same
   *  time) as crossingAdjustmentsMs above -- see shared/types.ts's CrossingIgnoreSet. */
  ignoredCrossings: CrossingIgnoreSet
  /** Whole-sequence trim, global ms spanning all clips. */
  trimStartMs: number
  trimEndMs: number
  /** Project-wide default font -- FORMULA1_FONT_ID or a real OS-installed font family name. Any
   *  widget's own fontFamily overrides this when set. */
  defaultFontFamily: string
  /** True for the duration of a real export -- the export pipeline already works from a one-time
   *  snapshot of `widgets` copied over IPC at the moment Export was clicked (structured-clone, not a
   *  live reference), so editing widgets afterward can never actually change that export's output.
   *  This flag exists purely so the UI can lock widget drag/resize and property-panel editing while
   *  it runs, to avoid the "did that just affect my export?" ambiguity, not to fix a real bug. */
  isExporting: boolean
  setImported: (imported: ImportResult | null) => void
  /** Appending more clips to an in-progress edit -- unlike setImported, this does NOT reset the
   *  playhead/startFinish/trim (the user is extending their existing timeline, not starting a new
   *  one). If trim previously extended to the old sequence's end, it's extended to the new end too
   *  (newly added clips are included in the export range by default); an explicit trim point
   *  somewhere in the middle is left alone. */
  updateImportedClips: (imported: ImportResult) => void
  /** A confirmed GPS timeline replacement invalidates all crossing identities. */
  replaceGpsSource: (imported: ImportResult) => void
  setCurrentTimeMs: (ms: number) => void
  setIsPlaying: (playing: boolean) => void
  setStartFinish: (latLon: TimingLine | null) => string | null
  setLineOptions: (options: Pick<TimingLine, 'interpolate' | 'headingDeg'>) => void
  setSectorTiming: (settings: SectorTimingSettings) => void
  setExcludedLaps: (excluded: LapExclusionSet) => void
  setLapExcluded: (key: string, excluded: boolean) => void
  setStartFinishRadiusM: (radiusM: number) => void
  /** Loading a saved project restores its own crossing adjustments verbatim (unlike setStartFinish,
   *  which resets them when the line changes -- a freshly loaded project didn't just "change" its start/finish
   *  point, it's opening with whatever was already saved for it). */
  setCrossingAdjustmentsMs: (adjustments: CrossingAdjustments) => void
  /** Nudges one crossing's correction by deltaMs (additive -- repeated clicks accumulate). */
  nudgeCrossing: (index: number, deltaMs: number) => void
  /** Clears a single crossing's correction back to zero. */
  resetCrossingAdjustment: (index: number) => void
  /** Same load-verbatim reasoning as setCrossingAdjustmentsMs above. */
  setIgnoredCrossings: (ignored: CrossingIgnoreSet) => void
  /** Marks a detected crossing (a false lap) as deleted -- excluded from every lap/sector/widget
   *  computation until restored. Keyed by DetectedCrossing.rawIndex (see laps.ts), the SAME index
   *  space nudgeCrossing/resetCrossingAdjustment use. */
  ignoreCrossing: (rawIndex: number) => void
  /** Restores a previously-deleted crossing. */
  restoreCrossing: (rawIndex: number) => void
  setTrim: (trimStartMs: number, trimEndMs: number) => void
  setDefaultFontFamily: (defaultFontFamily: string) => void
  setIsExporting: (isExporting: boolean) => void
}

function updatedTimeline(state: ProjectState, imported: ImportResult) {
  return {
    imported,
    trimEndMs: state.imported && state.trimEndMs >= state.imported.telemetry.videoDurationMs
      ? imported.telemetry.videoDurationMs
      : state.trimEndMs
  }
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  imported: null,
  projectGeneration: 0,
  currentTimeMs: 0,
  isPlaying: false,
  startFinish: null,
  sectorTiming: DEFAULT_SECTOR_TIMING,
  corners: [],
  setCorners: (corners) => set({ corners }),
  excludedLaps: {},
  startFinishRadiusM: DEFAULT_THRESHOLD_METERS,
  crossingAdjustmentsMs: {},
  ignoredCrossings: {},
  trimStartMs: 0,
  trimEndMs: 0,
  defaultFontFamily: FORMULA1_FONT_ID,
  isExporting: false,
  setImported: (imported) =>
    set((state) => ({
      imported,
      projectGeneration: state.projectGeneration + 1,
      reference: undefined,
      currentTimeMs: 0,
      isPlaying: false,
      startFinish: null,
      sectorTiming: DEFAULT_SECTOR_TIMING,
      corners: [],
      excludedLaps: {},
      startFinishRadiusM: DEFAULT_THRESHOLD_METERS,
      crossingAdjustmentsMs: {},
      ignoredCrossings: {},
      trimStartMs: 0,
      trimEndMs: imported?.telemetry.videoDurationMs ?? 0,
      defaultFontFamily: FORMULA1_FONT_ID
    })),
  updateImportedClips: (imported) =>
    set((state) => {
      const { imported: previous, startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings } = state
      const hasEdits = Object.keys(crossingAdjustmentsMs).length || Object.keys(ignoredCrossings).length
      const edits = previous && startFinish && hasEdits ? remapCrossingEdits(
        crossingReferences(previous.telemetry.samples, startFinish, startFinishRadiusM),
        crossingReferences(imported.telemetry.samples, startFinish, startFinishRadiusM),
        crossingAdjustmentsMs, ignoredCrossings
      ) : {}
      return { ...edits, ...updatedTimeline(state, imported) }
    }),
  replaceGpsSource: (imported) => set(state => ({
    ...updatedTimeline(state, imported), crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {}
  })),
  setCurrentTimeMs: (currentTimeMs) => set({ currentTimeMs }),
  setIsPlaying: (isPlaying) => set({ isPlaying }),
  setStartFinish: (startFinish) => {
    const { imported, startFinish: previous, startFinishRadiusM, sectorTiming } = get()
    if (sameTimingLine(previous, startFinish)) return null
    const moved = startFinish && (previous?.lat !== startFinish.lat || previous.lon !== startFinish.lon)
    let next = sectorTiming
    if (moved && imported && (sectorTiming.s1 || sectorTiming.s2)) {
      // A line move resets crossing edits. Validate against those same unadjusted crossings.
      const samples = imported.telemetry.samples
      const { crossings } = detectLapTiming(samples, startFinish, startFinishRadiusM)
      const result = relocateSectorTiming(samples, crossings, sectorTiming)
      if ('error' in result) return result.error
      next = result.settings
    }
    set({ startFinish, sectorTiming: next, crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {} })
    return null
  },
  setLineOptions: (options) => set(state => {
    if (!state.startFinish || !state.imported) return state
    const startFinish = { ...state.startFinish, ...options }
    if (sameTimingLine(state.startFinish, startFinish)) return state
    if (startFinish.headingDeg === undefined) delete startFinish.headingDeg
    const samples = state.imported.telemetry.samples
    return {
      startFinish,
      ...remapCrossingEdits(
        crossingReferences(samples, state.startFinish, state.startFinishRadiusM),
        crossingReferences(samples, startFinish, state.startFinishRadiusM),
        state.crossingAdjustmentsMs, state.ignoredCrossings
      )
    }
  }),
  setSectorTiming: (sectorTiming) => set({ sectorTiming }),
  setExcludedLaps: (excludedLaps) => set({ excludedLaps }),
  setLapExcluded: (key, excluded) => set((state) => {
    const excludedLaps = { ...state.excludedLaps }
    if (excluded) excludedLaps[key] = true
    else delete excludedLaps[key]
    return { excludedLaps }
  }),
  setStartFinishRadiusM: (startFinishRadiusM) => set(state =>
    state.startFinishRadiusM === startFinishRadiusM ? state :
      { startFinishRadiusM, crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {} }),
  setCrossingAdjustmentsMs: (crossingAdjustmentsMs) => set({ crossingAdjustmentsMs }),
  nudgeCrossing: (index, deltaMs) =>
    set((state) => {
      const key = String(index)
      const current = state.crossingAdjustmentsMs[key] ?? 0
      return { crossingAdjustmentsMs: { ...state.crossingAdjustmentsMs, [key]: current + deltaMs } }
    }),
  resetCrossingAdjustment: (index) =>
    set((state) => {
      const key = String(index)
      if (!(key in state.crossingAdjustmentsMs)) return {}
      const next = { ...state.crossingAdjustmentsMs }
      delete next[key]
      return { crossingAdjustmentsMs: next }
    }),
  setIgnoredCrossings: (ignoredCrossings) => set({ ignoredCrossings }),
  ignoreCrossing: (rawIndex) =>
    set((state) => ({ ignoredCrossings: { ...state.ignoredCrossings, [String(rawIndex)]: true } })),
  restoreCrossing: (rawIndex) =>
    set((state) => {
      const key = String(rawIndex)
      if (!(key in state.ignoredCrossings)) return {}
      const next = { ...state.ignoredCrossings }
      delete next[key]
      return { ignoredCrossings: next }
    }),
  setTrim: (trimStartMs, trimEndMs) => set({ trimStartMs, trimEndMs }),
  setDefaultFontFamily: (defaultFontFamily) => set({ defaultFontFamily }),
  setIsExporting: (isExporting) => set({ isExporting })
}))

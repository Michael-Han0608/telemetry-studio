import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { referenceTarget, type ReferenceResult, type ReferenceTarget } from '@shared/project/reference'
import { useProjectStore } from './projectStore'

function useTarget() {
  const imported = useProjectStore(s => s.imported)
  const startFinish = useProjectStore(s => s.startFinish)
  const startFinishRadiusM = useProjectStore(s => s.startFinishRadiusM)
  const sectorTiming = useProjectStore(s => s.sectorTiming)
  const crossingAdjustmentsMs = useProjectStore(s => s.crossingAdjustmentsMs)
  const ignoredCrossings = useProjectStore(s => s.ignoredCrossings)
  const excludedLaps = useProjectStore(s => s.excludedLaps)
  return useMemo(() => imported && referenceTarget({ imported, startFinish, startFinishRadiusM, sectorTiming,
    crossingAdjustmentsMs, ignoredCrossings, excludedLaps }),
  [imported, startFinish, startFinishRadiusM, sectorTiming, crossingAdjustmentsMs, ignoredCrossings, excludedLaps])
}

type State = { target: ReferenceTarget | null; result?: ReferenceResult; refresh: () => void;
  active?: import('@shared/project/reference').AlignedReference | null }
const ReferenceContext = createContext<State>({ target: null, refresh() {} })
export const useReference = () => useContext(ReferenceContext)

// Independent of panel visibility. An edit or a project switch invalidates the
// previous calculation synchronously, even before the new effect can run.
export function ReferenceProvider({ children }: { children: ReactNode }) {
  const link = useProjectStore(s => s.reference)
  const target = useTarget()
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(v => v + 1), [])
  const key = useMemo(() => ({ target, link, revision }), [target, link, revision])
  const [checked, setChecked] = useState<{ key: typeof key; result: ReferenceResult }>()
  const result = checked?.key === key ? checked.result : undefined
  useEffect(() => {
    if (!link || !target) return
    let valid = true
    window.api.loadReference(target, { ...link, link }).then(result => {
      if (valid) setChecked({ key, result })
    }).catch(() => { if (valid) setChecked({ key, result: { kind: 'unavailable' } }) })
    return () => { valid = false }
  }, [key, target, link])
  useEffect(() => {
    if (!link) return
    let valid = true
    const poll = async () => {
      if (result?.kind !== 'ok') return
      const same = await window.api.referenceUnchanged(link.source, link.project, result.stamp).catch(() => false)
      if (valid && !same) refresh()
    }
    const focus = () => result?.kind === 'ok' ? void poll() : result && refresh()
    const timer = window.setInterval(poll, 3000)
    const off = [window.api.onBestsChanged(annotationsOnly => { if (!annotationsOnly) refresh() }), window.api.onTracksChanged(refresh)]
    window.addEventListener('focus', focus)
    return () => {
      valid = false
      window.clearInterval(timer)
      window.removeEventListener('focus', focus)
      off.forEach(unsubscribe => unsubscribe())
    }
  }, [link, refresh, result])
  const active = link ? result?.kind === 'ok' ? result.active ?? null : null : undefined
  return <ReferenceContext.Provider value={{ target, result, active, refresh }}>{children}</ReferenceContext.Provider>
}

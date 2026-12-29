import { useState } from 'react'
import { kartModelSchema, type BestEdit, type BestRecord } from '@shared/project/bestHistory'
import { t } from '../i18n'

export function kartLabel(model?: string) { return model || t('Unknown') }

export function KartEditor({ record, models, edit, current = false }: {
  record: Pick<BestRecord, 'kartModel' | 'kartCandidates'>; models: string[]; edit: (change: BestEdit) => void; current?: boolean
}) {
  const [choice, setChoice] = useState(record.kartModel ? 'saved:' + record.kartModel : '')
  const [draft, setDraft] = useState('')
  const custom = choice === 'new'
  const parsed = kartModelSchema.safeParse(custom ? draft : choice.slice(6))
  const value = choice ? parsed.data : null
  // Another editor can remove the last saved instance of a pending choice.
  // Keep that choice visible until this editor saves or changes it.
  const options = !custom && value && !models.includes(value) ? [...models, value] : models
  return <div className="kart-editor">
    <label className="field"><span>{t(current ? 'This session’s kart' : 'Kart model')}</span>
      <select value={choice} onChange={e => setChoice(e.target.value)}>
        <option value="">{t('Unknown')}</option>
        {options.map(model => <option key={model} value={'saved:' + model}>{model}</option>)}
        <option value="new">{t('Enter a model…')}</option>
      </select>
    </label>
    {custom && <label className="field"><span>{t('Model name')}</span>
      <input type="text" maxLength={64} value={draft} onChange={e => setDraft(e.target.value)} />
    </label>}
    {record.kartCandidates && <small role="status">{t('Chapters have different models. Save a model or Unknown to resolve.')}
      {' '}{record.kartCandidates.join(' · ')}</small>}
    {custom && draft && !parsed.success && <small className="sector-timing-error">{t('Enter a valid name or choose Unknown.')}</small>}
    {choice && !custom && !parsed.success && <small role="alert">{t('Check the model name.')}</small>}
    <button className="property-panel__add" disabled={value === undefined || (!record.kartCandidates && value === (record.kartModel ?? null))}
      onClick={() => value !== undefined && edit({ action: 'kart', model: value })}>{t('Save model')}</button>
  </div>
}

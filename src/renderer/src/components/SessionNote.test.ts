import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { NOTE_LIMIT } from '@shared/project/bestHistory'
import { SessionNoteDialog } from './SessionNote'

function editor(fields: { note?: string; noteCandidates?: string[] }, available = true) {
  return renderToStaticMarkup(createElement(SessionNoteDialog, {
    record: { projectName: 'practice.gpo', source: '12345678', sessionId: '87654321', trackName: 'Practice', ...fields },
    available, retry: () => {}, save: () => true, close: () => {}
  }))
}

function expectNoteControls(html: string, available: boolean) {
  const disabled = (label: string) => {
    const attrs = html.match(new RegExp('<button([^>]*)>' + label + '</button>'))?.[1]
    return attrs?.includes('disabled=""')
  }
  expect(html).not.toMatch(/<textarea[^>]*\bdisabled\b/)
  expect(disabled('Cancel')).toBe(false)
  expect(disabled('Save note')).toBe(!available)
  expect(disabled('Delete note')).toBe(!available)
  expect(disabled('Retry')).toBe(available ? undefined : false)
  expect(html.includes('role="alert"')).toBe(!available)
}

it('offers no deletion on an empty session and cannot resave an unchanged note', () => {
  const empty = editor({})
  expect(empty).not.toContain('Delete note')
  expect(empty).toMatch(/<button[^>]*disabled=""[^>]*>Save note/)
  const saved = editor({ note: '<b>雨天</b>\nT2' })
  expect(saved).toContain('practice.gpo · 87654321')
  expect(saved).toContain('&lt;b&gt;雨天&lt;/b&gt;\nT2')
  expect(saved).toContain('Delete note')
  expect(saved).toMatch(/<button[^>]*disabled=""[^>]*>Save note/)
})

it('shows every chapter text in order with an editable draft and prevents an over-limit merge', () => {
  const short = editor({ noteCandidates: ['甲', '乙'] })
  expect(short).toContain('甲\n\n乙</textarea>')
  expect(short).not.toContain('disabled=""')
  const long = editor({ noteCandidates: ['甲'.repeat(NOTE_LIMIT), '乙'] })
  expect(long.match(/<li /g)).toHaveLength(2)
  expect(long).toContain('甲'.repeat(NOTE_LIMIT) + '\n\n乙</textarea>')
  expect(long).toContain('role="alert"')
  expect(long).toMatch(/<button[^>]*disabled=""[^>]*>Save note/)
})

it('keeps the saved note selectable and Cancel enabled when the library is unavailable', () => {
  const html = editor({ note: '雨天 & 低温\nT2 < T3' }, false)
  expect(html).toContain('practice.gpo · 87654321')
  expect(html).toContain('雨天 &amp; 低温\nT2 &lt; T3</textarea>')
  expect(html).toContain('Your draft is still here.')
  expectNoteControls(html, false)
})

// A valid chapter merge is immediately dirty, so Save depends on availability alone.
it.each([false, true])('gates both writes for a valid chapter draft with library available=%s', available => {
  const html = editor({ noteCandidates: ['T1 进弯', 'T2 出弯'] }, available)
  expect(html).toContain('T1 进弯\n\nT2 出弯</textarea>')
  expectNoteControls(html, available)
})

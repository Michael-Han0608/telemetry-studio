import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { KartEditor } from './KartModel'

it.each([true, false])('keeps the selected kart visible after its last other use disappears (current %s)', current => {
  const render = (models: string[]) => renderToStaticMarkup(createElement(KartEditor, {
    current, record: { kartModel: 'B' }, models, edit: () => {}
  }))
  for (const models of [['A', 'B'], ['A'], []]) {
    const markup = render(models)
    expect(markup.match(/value="saved:B"/g)).toHaveLength(1)
    expect(markup).toMatch(/<option[^>]*selected=""[^>]*>B<\/option>/)
  }
})

import { t, useLanguage } from '../i18n'
import type { ReactNode } from 'react'

interface Props {
  isOpen: boolean
  changelog: string
  onClose: () => void
}

type Block = { type: 'h1' | 'h2' | 'h3' | 'p'; text: string } | { type: 'bulletList'; items: string[] }

/** Splits `**bold**` runs out of an otherwise-plain line into JSX -- the only inline markdown syntax
 *  this changelog actually uses. */
function renderInline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? <strong key={i}>{part.slice(2, -2)}</strong> : <span key={i}>{part}</span>
  )
}

/** A deliberately minimal changelog-flavored markdown parser -- headings (#/##/###), bullet lists,
 *  and plain paragraphs, with indented continuation lines folded into the previous bullet/paragraph.
 *  Not a general-purpose markdown renderer; just enough for how CHANGELOG.md in this repo is
 *  actually written, so this feature doesn't need a new markdown-parsing dependency. */
function parseChangelog(markdown: string): Block[] {
  const blocks: Block[] = []
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('### ')) {
      blocks.push({ type: 'h3', text: line.slice(4) })
    } else if (line.startsWith('## ')) {
      blocks.push({ type: 'h2', text: line.slice(3) })
    } else if (line.startsWith('# ')) {
      blocks.push({ type: 'h1', text: line.slice(2) })
    } else if (line.startsWith('- ')) {
      const last = blocks[blocks.length - 1]
      const item = line.slice(2)
      if (last && last.type === 'bulletList') last.items.push(item)
      else blocks.push({ type: 'bulletList', items: [item] })
    } else {
      // A continuation line (wrapped description text) belongs to whatever came just before it.
      const last = blocks[blocks.length - 1]
      if (last && last.type === 'bulletList') last.items[last.items.length - 1] += ' ' + line
      else if (last && last.type === 'p') last.text += ' ' + line
      else blocks.push({ type: 'p', text: line })
    }
  }
  return blocks
}

function ChangelogView({ markdown }: { markdown: string }): React.JSX.Element {
  const blocks = parseChangelog(markdown)
  return (
    <div className="whats-new__body">
      {blocks.map((block, i) => {
        switch (block.type) {
          case 'h1':
            return <h1 key={i}>{block.text}</h1>
          case 'h2':
            return <h2 key={i}>{block.text}</h2>
          case 'h3':
            return <h3 key={i}>{block.text}</h3>
          case 'bulletList':
            return (
              <ul key={i}>
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </ul>
            )
          case 'p':
            return <p key={i}>{renderInline(block.text)}</p>
        }
      })}
    </div>
  )
}

function WhatsNewModal({ isOpen, changelog, onClose }: Props): React.JSX.Element | null {
  const language = useLanguage()
  if (!isOpen) return null
  return (
    <div className="whats-new__overlay" onMouseDown={onClose}>
      <div className="whats-new__panel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="whats-new__header">
          <span>{t("What's New")}</span>
          <button className="whats-new__close" onClick={onClose} aria-label={t("Close")}>
            ×
          </button>
        </div>
        <div className="whats-new__scroll">
          {language === 'zh-CN' ? <>
            <div className="whats-new__body">
              <h2>0.2.3 · 计时和遥测可靠性</h2>
              <ul>
                <li>追加视频时，手动微调和删除标记只保留在原过线点。新设起终点默认启用过线时间插值，旧工程沿用原设置。正反向都跑过时，可在过线画面锁定方向。</li>
                <li>预览和导出时，IMU 断流会隐藏受影响的读数。自动校准使用多个独立时段核对轴向。</li>
                <li>VBO 导入会跳过孤立的异常时间戳。可在“数据源”中分别反转记录仪的横向和纵向 G 值。</li>
                <li>恢复工程后再次保存时，缺少视频或遥测损坏的存档不会覆盖可用备份。</li>
              </ul>
              <h2>0.2.2 · 外部遥测与简体中文</h2>
              <ul>
                <li>通过“视频与 VBO”导入普通 MP4 或 MOV。在“数据源”中添加 VBO，检查定位质量、对齐时间并选择 G 值来源。</li>
                <li>欢迎页和编辑器都可以切换语言，软件会记住选择。已有工程的画面文字保持原样。</li>
              </ul>
              <h2>0.2.1 · 计时和保存修复</h2>
              <ul>
                <li>根据 GPS 运动方向辅助校准加速度计，过滤停车时定位漂移造成的误过线。</li>
                <li>工程和自动保存会保留上一份完整记录，当前记录损坏时可选择恢复。</li>
              </ul>
              {changelog && <details><summary>完整更新日志（英文）</summary><ChangelogView markdown={changelog} /></details>}
            </div>
          </> : changelog ? <ChangelogView markdown={changelog} /> : <p className="whats-new__empty">{t("Changelog not available.")}</p>}
        </div>
      </div>
    </div>
  )
}

export default WhatsNewModal

/** Client Cordis plugin entry registering the right-sidebar Sandbox Inspector tab and guide entry. */
import type { ComponentType } from 'react'
import xtermCss from '@xterm/xterm/css/xterm.css?inline'
import { SandboxGuideIcon } from './icons.tsx'
import { SandboxInspectorPanel, type SandboxInspectorPanelProps } from './SandboxInspectorPanel.tsx'
import panelCss from './styles.css?inline'

const PACKAGE_ID = '@transo/transo-sandbox-inspector'
const TAB_KIND = 'transo-sandbox-inspector'
const STYLE_TAG_ID = 'transo-sandbox-inspector-styles'

interface ClientSidebarTabsLike {
  register(def: {
    readonly id: string
    readonly kind: string
    readonly priority?: 'extension' | 'builtin' | 'fallback'
    readonly title: () => string
    readonly keepMounted?: boolean
    readonly guide?: ReadonlyArray<{
      readonly id: string
      readonly order?: number
      readonly title: () => string
      readonly description?: () => string
      readonly icon?: ComponentType
    }>
  }): () => void
}

interface ClientSlotsLike {
  inject(slotName: string, factory: () => () => void): () => void
  register(
    options: {
      readonly name: string
      readonly key: string
      readonly inject?: (sessionId: string) => Record<string, unknown>
    },
    component: ComponentType<SandboxInspectorPanelProps>,
  ): () => void
}

interface ClientContextLike {
  readonly slots: ClientSlotsLike
  readonly sidebarRightTabs: ClientSidebarTabsLike
  effect(fn: () => void | (() => void), label?: string): () => void
}

export const name = 'transo-sandbox-inspector-client'
export const inject = ['slots', 'sidebarRightTabs']

function injectPluginStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.getElementById(STYLE_TAG_ID)
  if (existing) existing.remove()
  const style = document.createElement('style')
  style.id = STYLE_TAG_ID
  style.dataset.plugin = PACKAGE_ID
  style.textContent = `${xtermCss}\n${panelCss}`
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

/**
 * Mount the right-sidebar Sandbox Inspector tab in DSH Web and Desktop Electron clients.
 * @param ctx - Browser Cordis context with `slots` and `sidebarRightTabs`.
 */
export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => injectPluginStyles(), 'transo-sandbox-inspector: styles')

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: PACKAGE_ID,
    kind: TAB_KIND,
    priority: 'extension',
    title: () => 'Sandbox',
    keepMounted: true,
    guide: [{
      id: 'open',
      order: 60,
      title: () => 'Sandbox',
      description: () => '实时观测阿里云 Sandbox 执行流、租约、PTY 终端、进程与会话文件',
      icon: SandboxGuideIcon,
    }],
  }), 'transo-sandbox-inspector: sidebar tab')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    {
      name: 'sidebar.right.pane.tab',
      key: PACKAGE_ID,
      inject: (sessionId: string) => ({ sessionId }),
    },
    SandboxInspectorPanel,
  )), 'transo-sandbox-inspector: sidebar body')
}

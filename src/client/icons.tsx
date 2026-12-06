/** Crisp 14-16px inline SVG icons aligned with DSH UI icon discipline (zero emojis). */
import type { ReactNode } from 'react'

interface IconProps {
  readonly size?: number
  readonly className?: string
}

export function IconSandbox({ size = 14, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 -58 924 924" fill="none" aria-hidden="true" className={className}>
      <circle cx="461" cy="105" r="73" fill="#c95eff" />
      <g fill="#a900ff">
        <circle cx="341" cy="303" r="73" />
        <circle cx="581" cy="303" r="73" />
      </g>
      <g fill="#6b00a1">
        <circle cx="225" cy="501" r="73" />
        <circle cx="463" cy="501" r="73" />
        <circle cx="701" cy="501" r="73" />
      </g>
      <g fill="#410063">
        <circle cx="104" cy="703" r="73" />
        <circle cx="342" cy="703" r="73" />
        <circle cx="581" cy="703" r="73" />
        <circle cx="819" cy="703" r="73" />
      </g>
    </svg>
  )
}

export function SandboxGuideIcon(): ReactNode {
  return <IconSandbox size={18} />
}

export function IconActivity({ size = 14, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M1.75 8.25h2.5l1.75-4.5 3.25 8.5 1.85-4h3.15" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconTerminal({ size = 14, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <rect x="2" y="2.75" width="12" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <path d="m5 6.25 2.25 1.75L5 9.75M8.5 10h2.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconCpu({ size = 14, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.25" stroke="currentColor" strokeWidth="1.35" />
      <path d="M6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

export function IconFolder({ size = 14, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M2 4.25A1.25 1.25 0 0 1 3.25 3h3l1.35 1.5h5.15A1.25 1.25 0 0 1 14 5.75v6A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  )
}

export function IconFile({ size = 14, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M4 2.25h5.25L12.5 5.5v8.25H4V2.25Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M9 2.25V5.75h3.5" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  )
}

export function IconCopy({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
      <path d="M3.5 10.5H3A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

export function IconCheck({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="m3.5 8.5 3 3 6-6.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconRefresh({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M13 8a5 5 0 1 1-1.45-3.52M13 2.75v2.5h-2.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconSearch({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <circle cx="7.25" cy="7.25" r="4.5" stroke="currentColor" strokeWidth="1.35" />
      <path d="m10.75 10.75 3 3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

export function IconChevronUp({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="m4 10 4-4 4 4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconPin({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M5.25 2.5h5.5l-.75 4 2 2v1.25H4V8.5l2-2-.75-4ZM8 9.75V14" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconDownload({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M8 2.25v7.5m0 0L5.25 7M8 9.75 10.75 7M2.75 11.75v1.5h10.5v-1.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconLock({ size = 13, className }: IconProps): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <rect x="3.25" y="7" width="9.5" height="6.5" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

import type { ReactNode } from 'react'

const shapes: Record<string, ReactNode> = {
  check: <polyline points="5,12 9,16 19,6" />,
  terminal: (
    <>
      <polyline points="4,5 10,11 4,17" />
      <line x1="12" y1="18" x2="20" y2="18" />
    </>
  ),
  folder: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M3 7V4h7l3 3" />
    </>
  ),
  history: (
    <>
      <path d="M3 11a9 9 0 1 1 1 6" />
      <polyline points="3,3 3,11 10,11" />
      <polyline points="12,7 12,12 16,14" />
    </>
  ),
  layers: (
    <>
      <polyline points="2,8 12,3 22,8 12,13 2,8" />
      <polyline points="2,13 12,18 22,13" />
      <polyline points="2,18 12,23 22,18" />
    </>
  ),
  play: <polygon points="8,4 20,12 8,20" />,
  copy: (
    <>
      <rect x="8" y="8" width="12" height="13" rx="2" />
      <path d="M15 4H4v12" />
    </>
  ),
  monitor: (
    <>
      <rect x="3" y="3" width="18" height="13" rx="2" />
      <path d="M8 21h8M12 16v5" />
    </>
  ),
  cpu: (
    <>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M10 2v4m4-4v4m-4 12v4m4-4v4" />
      <path d="M2 10h4m-4 4h4m12-4h4m-4 4h4" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9 9a3 3 0 0 1 6 0c0 2-3 2-3 4m0 3h.01" />
    </>
  ),
  settings: (
    <>
      <path d="M4 6h16M4 12h16M4 18h16" />
      <circle cx="8" cy="6" r="2" />
      <circle cx="16" cy="12" r="2" />
      <circle cx="9" cy="18" r="2" />
    </>
  ),
}

export function Icon({ name, className = '' }: { name: string; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={`icon ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {shapes[name] ?? shapes.layers}
    </svg>
  )
}

import React from 'react'

export type MonitorIconName =
  | 'pulse'
  | 'folder'
  | 'date'
  | 'down'
  | 'next'
  | 'back'
  | 'grid'
  | 'tasks'
  | 'tools'
  | 'skills'
  | 'token'
  | 'context'
  | 'check'
  | 'clock'
  | 'search'
  | 'cache'
  | 'refresh'
  | 'sidebar'
  | 'arrowLeft'

const ICON_PATHS: Readonly<Record<MonitorIconName, string>> = {
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  date: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM7 3v4m10-4v4M3 10h18',
  down: 'm6 9 6 6 6-6',
  next: 'm9 6 6 6-6 6',
  back: 'm15 6-6 6 6 6',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  tasks: 'M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM8 2v4m8-4v4M8 12l3 3 5-6',
  tools: 'M15 4a6 6 0 0 0-7 8L3 17a2.5 2.5 0 0 0 4 4l5-6a6 6 0 0 0 8-8l-4 4-3-3 4-4z',
  skills: 'm10 4 2.5 7L19 13l-6.5 2.5L10 22l-2.5-6.5L1 13l6.5-2zM19 2v6m-3-3h6',
  token: 'M20 8c0 2-3.6 4-8 4S4 10 4 8s3.6-4 8-4 8 2 8 4ZM4 8v8c0 2 3.6 4 8 4s8-2 8-4V8M4 12c0 2 3.6 4 8 4s8-2 8-4',
  context: 'm12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
  check: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9ZM8 12l3 3 5-6',
  clock: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9ZM12 7v5l3 2',
  search: 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2 6 6 6-6 6',
  cache: 'M4 9a8.5 8.5 0 0 1 15-3l2 3m0-5v5h-5M20 15a8.5 8.5 0 0 1-15 3l-2-3m0 5v-5h5',
  refresh: 'M20 10a8.25 8.25 0 1 0-.9 6M20 4v6h-6',
  sidebar: 'M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zM9 4v16',
  arrowLeft: 'M19 12H5m7-7-7 7 7 7',
}

export function MonitorIcon({ name, size = 15, color = 'currentColor' }: {
  readonly name: MonitorIconName
  readonly size?: number
  readonly color?: string
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  )
}

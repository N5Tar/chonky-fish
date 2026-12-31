import React, { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react'

interface DropdownHandle {
  sync(): void
  destroy(): void
}

// React owns the value and options. Install the desktop menu before paint and
// restore the form control before React detaches it or switches settings panes.
export function Dropdown(props: ComponentPropsWithoutRef<'select'>) {
  const control = useRef<HTMLSelectElement>(null)
  const menu = useRef<DropdownHandle | null>(null)
  useLayoutEffect(() => {
    menu.current = window.ChonkyFishUI?.enhanceSelect(control.current) ?? null
    return () => {
      menu.current?.destroy()
      menu.current = null
    }
  }, [])
  useLayoutEffect(() => {
    menu.current?.sync()
  })
  return <select ref={control} {...props} />
}

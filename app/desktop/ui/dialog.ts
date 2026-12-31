// Safari can restore focus to a scroll container when a button opens a
// modal with the mouse. Give it the actual invoker before showModal().
export function showDialog(dialog: HTMLDialogElement, invoker?: HTMLElement | null): void {
  invoker?.focus({ preventScroll: true })
  dialog.showModal()
}

// A native ::backdrop retargets pointer events to the dialog. Require both
// ends of a click outside, so selecting text across the edge is harmless.
export function dismissOnBackdrop(
  dialog: HTMLDialogElement,
  dismiss: () => void = () => dialog.close(),
): () => void {
  let pressed = false
  function outside(event: MouseEvent): boolean {
    if (event.target !== dialog || event.button !== 0 || !dialog.matches(':modal')) return false
    const rect = dialog.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX >= rect.right ||
      event.clientY < rect.top || event.clientY >= rect.bottom
  }
  function down(event: PointerEvent): void { pressed = outside(event) }
  function cancel(): void { pressed = false }
  function click(event: MouseEvent): void {
    const close = pressed && outside(event)
    pressed = false
    if (close) dismiss()
  }
  dialog.addEventListener('pointerdown', down, { capture: true })
  dialog.addEventListener('pointercancel', cancel)
  dialog.addEventListener('click', click, { capture: true })
  return () => {
    dialog.removeEventListener('pointerdown', down, { capture: true })
    dialog.removeEventListener('pointercancel', cancel)
    dialog.removeEventListener('click', click, { capture: true })
  }
}

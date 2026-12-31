import React from 'react'
import { createPortal } from 'react-dom'

export interface WebkitMessageHandler {
  postMessage(body: unknown): Promise<unknown>
  readonly multiple?: boolean
  isFront?(key: string): boolean
}

export interface ToolProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  readonly label: string
  readonly icon: React.ComponentType
  readonly 'data-action'?: string
  readonly 'data-external-href'?: string
}

export const nameOf = (path: string): string => path.split('/').filter(Boolean).at(-1) || path

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

export function message(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string' && error.message) return error.message
  return String(error)
}

export function urlHost(raw: string): string {
  try { return new URL(raw).host } catch { return raw }
}

export function getMessageHandler(name: string): WebkitMessageHandler | undefined {
  const webkit: unknown = Reflect.get(window, 'webkit')
  if (!isRecord(webkit)) return undefined
  const handlers: unknown = webkit.messageHandlers
  if (!isRecord(handlers)) return undefined
  const handler: unknown = handlers[name]
  if (!isRecord(handler) || typeof handler.postMessage !== 'function') return undefined
  const post = handler.postMessage
  const isFront = typeof handler.isFront === 'function' ? handler.isFront : undefined
  return {
    postMessage(body: unknown): Promise<unknown> {
      try {
        return Promise.resolve(Reflect.apply(post, handler, [body]))
      } catch (error) {
        return Promise.reject(error)
      }
    },
    ...(typeof handler.multiple === 'boolean' ? { multiple: handler.multiple } : {}),
    ...(isFront ? { isFront: (key: string) => Boolean(Reflect.apply(isFront, handler, [key])) } : {}),
  }
}

export function hasMessageHandler(name: string): boolean {
  const webkit: unknown = Reflect.get(window, 'webkit')
  if (!isRecord(webkit)) return false
  const handlers: unknown = webkit.messageHandlers
  return isRecord(handlers) && Boolean(handlers[name])
}

export function Tool({ label, icon: Icon, ...props }: ToolProps) {
  return <button type="button" className="tool-icon" aria-label={label} title={label} {...props}><Icon /></button>
}

// Keep each tool next to its view's state, but render it in the shared title bar.
export function InspectorTools({ children, className = '' }: { readonly children?: React.ReactNode; readonly className?: string }) {
  const container = document.getElementById('inspectorActions')
  return container ? createPortal(<div className={'inspector-tools ' + className}>{children}</div>, container) : null
}

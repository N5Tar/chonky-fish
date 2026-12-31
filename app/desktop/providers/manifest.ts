// Same permission fingerprint in the desktop host and the work child.
export const modelPlugin = Object.freeze({
  id: 'connections.models',
  version: '1.0.0',
  permissions: ['routes', 'models.manage', 'network'],
  requires: [] as string[],
})

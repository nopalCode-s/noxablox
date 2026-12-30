export function normalizeWorkspacePath(input: string) {
  const path = String(input || '').replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!path || path.length > 240 || path.includes('\0')) throw new Error('Invalid workspace path.');
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.git'))) {
    throw new Error('Path traversal and hidden Git paths are not allowed.');
  }
  return parts.join('/');
}

export function assertTextSize(value: string) {
  if (new TextEncoder().encode(value).byteLength > 262144) throw new Error('Files are limited to 256 KB in this lightweight workspace.');
}

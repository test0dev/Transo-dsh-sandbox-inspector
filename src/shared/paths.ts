/** Mount-root allowlist validation for Sandbox file inspection and PTY cwd. */
import type { SandboxLeaseMounts } from './protocol.ts'

/**
 * Normalize a POSIX path and ensure it stays within one of the Gateway-approved mount roots.
 * Rejects backslashes, null bytes, relative paths, and `..` traversal segments.
 * @param rawPath - Requested absolute path inside the Sandbox.
 * @param mounts - Validated mount roots from the active Sandbox lease.
 * @returns Normalized absolute path inside an allowed mount root.
 * @throws {Error} When the path is malformed or outside all allowed mounts.
 */
export function validateAllowedMountPath(rawPath: string, mounts: SandboxLeaseMounts): string {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error('路径包含非法字符')
  }
  const trimmed = rawPath.trim()
  if (!trimmed.startsWith('/')) {
    throw new Error('路径必须是绝对 POSIX 路径')
  }
  const rawSegments = trimmed.split('/')
  if (rawSegments.includes('..') || rawSegments.includes('.')) {
    throw new Error('路径不允许包含 . 或 .. 段')
  }
  const normalized = '/' + rawSegments.filter(Boolean).join('/')
  const allowedRoots = [mounts.user, mounts.shared, mounts.lake, mounts.skill_data]
    .map(root => '/' + root.split('/').filter(Boolean).join('/'))
  const permitted = allowedRoots.some(root => normalized === root || normalized.startsWith(root + '/'))
  if (!permitted) {
    throw new Error('路径超出允许访问的挂载目录范围')
  }
  return normalized
}

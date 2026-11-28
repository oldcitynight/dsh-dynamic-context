// SPDX-License-Identifier: GPL-3.0-only
import { digest } from 'dsh-better-task-grapth/core'
export function roleRunId(role, uuid) {
  const hash = digest(role)
  const component = role.length > hash.length ? 'hash_' + hash : role
  return 'revision_' + component + '_' + uuid
}

// SPDX-License-Identifier: GPL-3.0-only
import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod'
import { PRELOAD_BYTES } from '../context-budget.mjs'
import { digest } from 'dsh-better-task-grapth/core'
import presets from '../policies/context-templates.json' with { type: 'json' }
import bundled from '../policies/roles.json' with { type: 'json' }
export const ROLE_DIRECTORY = 'dynamicContextRoles'
export const roleId = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]*$/)
  .refine(v => !['constructor', 'prototype', '__proto__'].includes(v))
export const informationKind = z.enum(['contract', 'shared', 'report', 'role', 'tool', 'reasoning', 'event'])
const list = item => z.array(item).refine(values => new Set(values).size === values.length)
const tools = z
  .object({
    mode: z.enum(['whitelist', 'blacklist']),
    ids: list(z.string().min(1)),
    registeredExtensions: z.boolean().optional()
  })
  .strict()
const information = list(informationKind)
const typeDef = z
  .object({
    label: z.string().min(1),
    effects: list(z.enum(['work', 'read', 'report'])).default([]),
    information,
    tools
  })
  .strict()
const roleDef = z
  .object({
    type: roleId,
    context: z.string().trim().min(1),
    label: z.string().min(1).optional(),
    enabled: z.boolean().default(false),
    templates: list(z.enum(Object.keys(presets))).optional(),
    tools: tools.optional(),
    information: information.optional(),
    slots: list(z.enum(['role', 'entry', 'runtime', 'tools', 'archive', 'image'])).optional()
  })
  .strict()
export const roleSettings = {
  types: z
    .record(
      roleId,
      typeDef.partial().extend({ effects: list(z.enum(['work', 'read', 'report'])).optional() })
    )
    .optional(),
  roles: z.record(roleId, roleDef.partial().extend({ enabled: z.boolean().optional() })).optional(),
  activation: z.record(roleId, z.boolean()).optional()
}
const builtin = 'dsh-dynamic-context'
const original = Symbol(builtin)
const bindings = new AsyncLocalStorage()
export const withRoleBinding = (directory, profile, fn) => bindings.run({ directory, profile }, fn)
export const withoutRoleBinding = fn => bindings.exit(fn)
export const roleSession = (directory, fn) => bindings.run({ directory, profile: null }, fn)
export function pinRoleSession(directory, profile) {
  const session = bindings.getStore()
  if (session?.directory !== directory) throw Error('ROLE_SESSION_REQUIRED')
  session.profile = profile
}
export class RoleDirectory {
  #types = new Map()
  #roles = new Map()
  #activation = new Map()
  constructor(config = {}, preloadBytes = PRELOAD_BYTES) {
    this.preloadBytes = preloadBytes
    for (const [id, value] of Object.entries(bundled.types)) this.registerType(id, value, original)
    for (const [id, value] of Object.entries(bundled.roles)) this.registerRole(id, value, original)
    for (const [id, value] of Object.entries(config.types ?? {})) {
      const prior = this.#types.get(id)?.data
      this.#types.delete(id)
      this.registerType(id, { ...prior, ...value }, 'configuration')
    }
    for (const [id, value] of Object.entries(config.roles ?? {})) {
      const prior = this.#roles.get(id)?.data
      this.#roles.delete(id)
      this.registerRole(id, { ...prior, ...value }, 'configuration')
    }
    for (const [id, value] of Object.entries(config.activation ?? {})) this.setEnabled(id, value)
  }
  #add(store, id, data, source) {
    roleId.parse(id)
    if (store.has(id)) throw Error('ROLE_REGISTRATION_DUPLICATE: ' + id)
    if (source === builtin) throw Error('ROLE_SOURCE_RESERVED')
    const row = { data, source: source === original ? builtin : source }
    store.set(id, row)
    return () => {
      if (store.get(id) === row) store.delete(id)
    }
  }
  registerType(id, data, source = 'plugin') {
    const remove = this.#add(this.#types, id, typeDef.parse(data), source)
    return () => {
      if ([...this.#roles.values()].some(row => row.data.type === id)) throw Error('ROLE_TYPE_IN_USE: ' + id)
      remove()
    }
  }
  registerRole(id, data, source = 'plugin') {
    const parsed = roleDef.parse(data)
    if (source !== original && Buffer.byteLength(parsed.context) > this.preloadBytes)
      throw Error('ROLE_PRELOAD_LIMIT: ' + id)
    if (!this.#types.has(parsed.type)) throw Error('ROLE_TYPE_UNKNOWN: ' + parsed.type)
    const dispose = this.#add(this.#roles, id, parsed, source)
    return () => {
      dispose()
      if (!this.#roles.has(id)) this.#activation.delete(id)
    }
  }
  setEnabled(id, enabled) {
    this.resolve(id)
    this.#activation.set(id, z.boolean().parse(enabled))
  }
  frozen(id) {
    const b = bindings.getStore()
    return b?.directory === this ? b.profile?.[id] : undefined
  }
  resolve(id, active = false) {
    const bound = bindings.getStore()
    if (bound?.directory === this && bound.profile) {
      const saved = bound.profile[id]
      if (!saved) throw Error('ROLE_NOT_BOUND: ' + id)
      return structuredClone(saved)
    }
    const row = this.#roles.get(id)
    if (!row) throw Error('ROLE_UNKNOWN: ' + id)
    const role = row.data,
      type = this.#types.get(role.type).data
    const effective = {
      id,
      source: row.source,
      type: role.type,
      label: role.label ?? id,
      enabled: this.#activation.get(id) ?? role.enabled,
      effects: type.effects,
      information: role.information ?? type.information,
      tools: role.tools ?? type.tools,
      context: role.context,
      templates: role.templates ?? [],
      slots: role.slots ?? ['role', 'tools', 'archive']
    }
    if (active && !effective.enabled) throw Error('ROLE_DISABLED: ' + id)
    return structuredClone({ ...effective, version: digest(effective) })
  }
  contexts(id) {
    const row = this.resolve(id)
    return {
      context: row.context,
      templates: Object.fromEntries(row.templates.map(key => [key, structuredClone(presets[key])]))
    }
  }
  listTypes() {
    return [...this.#types].map(([id, row]) => structuredClone({ id, source: row.source, ...row.data }))
  }
  list() {
    const current = bindings.getStore()
    if (current?.directory === this && current.profile) return structuredClone(Object.values(current.profile))
    return [...this.#roles.keys()].sort().map(id => this.resolve(id))
  }
  profile() {
    return bindings.exit(() =>
      Object.fromEntries(
        this.list()
          .filter(r => r.enabled)
          .map(r => [r.id, r])
      )
    )
  }
}
export const bundledRoles = new RoleDirectory()

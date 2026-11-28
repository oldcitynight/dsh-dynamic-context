// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest } from 'dsh-better-task-grapth/core'
import { flowError } from 'dsh-better-task-grapth/workflow-sdk'
import { privateFile } from '../workflow-database.mjs'

const schema = `
CREATE TABLE IF NOT EXISTS flow_invocation(id TEXT PRIMARY KEY,hook TEXT,scope TEXT,version TEXT,data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS flow_active ON flow_invocation(hook,scope)
  WHERE json_extract(data,'$.status') IN ('running','waiting');
CREATE TABLE IF NOT EXISTS flow_step(inv TEXT,k TEXT,hash TEXT,phase TEXT,value TEXT,PRIMARY KEY(inv,k));
CREATE TABLE IF NOT EXISTS flow_event(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,scope TEXT,kind TEXT,value TEXT);
CREATE INDEX IF NOT EXISTS flow_event_scope ON flow_event(scope,seq);
CREATE TABLE IF NOT EXISTS flow_material(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,scope TEXT,kind TEXT,preview TEXT,body TEXT);
CREATE INDEX IF NOT EXISTS flow_material_scope ON flow_material(scope,seq);
CREATE TABLE IF NOT EXISTS flow_owner(scope TEXT PRIMARY KEY,owner TEXT,generation INTEGER);
CREATE TABLE IF NOT EXISTS flow_source(id TEXT PRIMARY KEY,scope TEXT);
CREATE TABLE IF NOT EXISTS flow_index(scope TEXT PRIMARY KEY,version TEXT);
CREATE TABLE IF NOT EXISTS flow_binding(hash TEXT PRIMARY KEY,profile TEXT);
CREATE TABLE IF NOT EXISTS flow_script_archive(hash TEXT PRIMARY KEY,body BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS flow_script_recovery(origin TEXT PRIMARY KEY,bindingHash TEXT NOT NULL,sha256 TEXT NOT NULL,provenance TEXT NOT NULL);
`
export class FlowJournal {
  constructor(runner) {
    this.runner = runner
    this.host = runner.storage?.db
    if (this.host) this.db = this.host.db
    else {
      fs.mkdirSync(runner.config.directory, { recursive: true, mode: 0o700 })
      const file = path.join(runner.config.directory, 'flow-journal.sqlite')
      fs.closeSync(
        fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600)
      )
      privateFile(file)
      this.db = new DatabaseSync(file)
      this.db.exec('PRAGMA busy_timeout=3000')
    }
    this.tx(() => this.db.exec(schema))
  }
  q(sql) {
    return this.host ? this.host.q(sql) : this.db.prepare(sql)
  }
  write(sql, ...values) {
    return this.tx(() => this.q(sql).run(...values))
  }
  tx(fn) {
    if (this.host) return this.host.transaction(fn)
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  close() {
    if (!this.host) this.db.close()
  }
  get(id) {
    const row = this.q('SELECT data FROM flow_invocation WHERE id=?').get(id)
    return row && JSON.parse(row.data)
  }
  bind(row, profile) {
    return this.tx(() => {
      const saved = this.get(row.id)
      if (saved) return saved
      this.q('INSERT OR IGNORE INTO flow_binding VALUES(?,?)').run(row.profile, JSON.stringify(profile))
      this.q('INSERT INTO flow_invocation VALUES(?,?,?,?,?)').run(
        row.id,
        row.hook,
        row.scope,
        row.profile,
        JSON.stringify(row)
      )
      this.event(row.id, 'bound', row.scope, { hook: row.hook, binding: row.binding })
      return row
    })
  }
  profile(hash) {
    return JSON.parse(this.q('SELECT profile FROM flow_binding WHERE hash=?').get(hash).profile)
  }
  save(row) {
    this.write('UPDATE flow_invocation SET data=? WHERE id=?', JSON.stringify(row), row.id)
    return row
  }
  event(key, kind, scope, value) {
    const id = digest([key, kind])
    this.write(
      'INSERT OR IGNORE INTO flow_event(id,scope,kind,value) VALUES(?,?,?,?)',
      id,
      scope,
      kind,
      JSON.stringify(value)
    )
    return id
  }
  scriptRecovery(origin) {
    return this.q(
      `SELECT r.bindingHash,r.sha256,r.provenance,a.body,json_extract(e.value,'$.sourceRef') AS sourceRef
         FROM flow_script_recovery r LEFT JOIN flow_script_archive a ON a.hash=r.sha256
         LEFT JOIN flow_event e ON e.id=? WHERE r.origin=?`
    ).get(digest([origin, 'legacy-script-recovered']), origin)
  }
  recordScriptRecovery(origin, bindingHash, body, receipt) {
    // Called within the transaction that checked the live invocation.
    const prior = this.q(
      `SELECT r.bindingHash,r.sha256,r.provenance,json_extract(e.value,'$.sourceRef') AS sourceRef
         FROM flow_script_recovery r LEFT JOIN flow_event e ON e.id=? WHERE r.origin=?`
    ).get(digest([origin, 'legacy-script-recovered']), origin)
    if (
      prior?.bindingHash === bindingHash &&
      prior.sha256 === receipt.sha256 &&
      prior.provenance === receipt.provenance &&
      prior.sourceRef === receipt.sourceRef
    )
      return
    if (
      prior?.sha256 !== receipt.extends ||
      (prior && (prior.bindingHash !== bindingHash || prior.sourceRef !== receipt.sourceRef))
    )
      throw flowError('FLOW_SCRIPT_RECOVERY_CONFLICT', origin)
    this.q('INSERT OR IGNORE INTO flow_script_archive(hash,body) VALUES(?,?)').run(receipt.sha256, body)
    if (prior) {
      this.q('UPDATE flow_script_recovery SET sha256=?,provenance=? WHERE origin=?').run(
        receipt.sha256,
        receipt.provenance,
        origin
      )
      this.event(digest([origin, receipt.sha256]), 'legacy-script-extended', receipt.scopeId, receipt)
    } else {
      this.q('INSERT INTO flow_script_recovery(origin,bindingHash,sha256,provenance) VALUES(?,?,?,?)').run(
        origin,
        bindingHash,
        receipt.sha256,
        receipt.provenance
      )
      this.event(origin, 'legacy-script-recovered', receipt.scopeId, receipt)
    }
  }
  step(inv, k) {
    const row = this.q('SELECT hash,phase,value FROM flow_step WHERE inv=? AND k=?').get(inv, k)
    return row && { ...row, value: JSON.parse(row.value ?? 'null') }
  }
  start(inv, k, hash) {
    this.write("INSERT INTO flow_step VALUES(?,?,?,'started',NULL)", inv, k, hash)
  }
  finish(inv, k, hash, value) {
    const result = this.write(
      "UPDATE flow_step SET phase='done',value=? WHERE inv=? AND k=? AND hash=? AND phase='started'",
      JSON.stringify(value),
      inv,
      k,
      hash
    )
    if (!result.changes) throw flowError('FLOW_STEP_STALE')
  }
  atomic(inv, k, hash, action) {
    return this.tx(() => {
      const old = this.step(inv, k)
      if (old?.hash && old.hash !== hash) throw flowError('FLOW_REPLAY_DIVERGED')
      if (old?.phase === 'done') return old.value
      if (!old) this.start(inv, k, hash)
      const value = action({ id: digest([inv, k]), invocation: this.get(inv) })
      if (value?.then) throw flowError('FLOW_ASYNC_TRANSACTION')
      this.finish(inv, k, hash, value ?? null)
      return value ?? null
    })
  }
  put(scope, kind, key, body) {
    if (body === undefined) return
    const raw = JSON.stringify(body),
      id = digest([scope, kind, key, digest(body)])
    const preview = Array.from((typeof body === 'string' ? body : raw).slice(0, 1024))
      .slice(0, 512)
      .join('')
    this.write(
      'INSERT OR IGNORE INTO flow_material(id,scope,kind,preview,body) VALUES(?,?,?,?,?)',
      id,
      scope,
      kind,
      preview,
      raw
    )
    return id
  }
  list(scopes, { cursor = 0, through, limit = 32, kinds }, events = false) {
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      (through !== undefined && (!Number.isSafeInteger(through) || through < 0))
    )
      throw flowError('FLOW_PAGE_INVALID')
    const table = events ? 'flow_event' : 'flow_material',
      max = through ?? this.q('SELECT IFNULL(MAX(seq),0) AS n FROM ' + table).get().n
    const where = kinds ? ' AND kind IN(SELECT value FROM json_each(?))' : ''
    const rows = this.q(
      'SELECT seq,id,scope,kind,' +
        (events ? 'value' : 'preview') +
        ' FROM ' +
        table +
        ' WHERE scope IN(SELECT value FROM json_each(?)) AND seq>? AND seq<=?' +
        where +
        ' ORDER BY seq LIMIT ?'
    ).all(JSON.stringify(scopes), cursor, max, ...(kinds ? [JSON.stringify(kinds)] : []), limit)
    if (events) for (const row of rows) row.value = JSON.parse(row.value)
    return { rows, cursor: rows.at(-1)?.seq ?? cursor, through: max }
  }
  getMaterial(scopes, id, kinds) {
    const row = this.q(
      'SELECT body,kind FROM flow_material WHERE id=? AND scope IN(SELECT value FROM json_each(?))'
    ).get(id, JSON.stringify(scopes))
    if (!row || (kinds && !kinds.includes(row.kind))) throw flowError('FLOW_MATERIAL_NOT_VISIBLE')
    return JSON.parse(row.body)
  }
}

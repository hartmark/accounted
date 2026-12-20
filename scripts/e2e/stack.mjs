import { randomBytes, createHmac, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { root, runtimeDir, owner, prefix, label, endpoints, saveRuntime, readRuntime } from './runtime.mjs'

const images = {
  db: 'docker.io/supabase/postgres:17.6.1.136',
  auth: 'docker.io/supabase/gotrue:v2.197.0',
  rest: 'docker.io/postgrest/postgrest:v14.18',
  storage: 'docker.io/supabase/storage-api:v1.81.0',
  realtime: 'docker.io/supabase/realtime:v2.143.3',
  gateway: 'docker.io/library/caddy:2',
}
const services = ['gateway', 'realtime', 'storage', 'rest', 'auth', 'db']

/** Hash bootstrap and migration contents to reject incompatible cached schemas. */
function schemaFingerprint() {
  const hash = createHash('sha256')
  for (const file of ['tests/pg/bootstrap.sql', 'supabase/bootstrap.sql',
    ...readdirSync(path.join(root, 'supabase/migrations')).filter(name => name.endsWith('.sql')).sort().map(name => `supabase/migrations/${name}`)]) {
    hash.update(file).update(readFileSync(path.join(root, file)))
  }
  return hash.digest('hex')
}

/** Run Podman with bounded output and report failures without leaking service logs. */
function command(args, input) {
  const result = spawnSync('podman', args, { input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.status !== 0) {
    // Service logs can contain generated credentials. Keep them private.
    const logPath = path.join(runtimeDir, 'stack-error.log')
    writeFileSync(logPath, `${result.stdout ?? ''}\n${result.stderr ?? ''}\n${result.error ?? ''}`, { mode: 0o600 })
    throw new Error(`Podman operation failed. Private details in ${logPath}`)
  }
  return result.stdout.trim()
}

/** Check the resource ownership label before operating on a container or network. */
function owned(name, kind = 'container') {
  const result = spawnSync('podman', [kind, 'inspect', name], { encoding: 'utf8' })
  if (result.status !== 0) return false
  const info = JSON.parse(result.stdout)[0]
  const labels = kind === 'container' ? info.Config.Labels : info.labels
  if (labels?.['io.accounted.e2e'] !== owner) throw new Error(`Refusing to modify unowned resource ${name}`)
  return true
}

/** Require the isolated database to belong to this checkout before seeding or serving. */
export function assertOwnedDatabase() {
  if (!owned(`${prefix}-db`)) throw new Error('The isolated E2E database is not running')
  if (!owned(`${prefix}-gateway`)) throw new Error('The isolated E2E gateway is not running')
}

/** Apply SQL through the owned database container using the required bootstrap role. */
function sql(input, role = 'postgres') {
  return command(['exec', '-i', `${prefix}-db`, 'psql', '-U', role, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], input)
}

export class ServiceStartupTimeout extends Error {}


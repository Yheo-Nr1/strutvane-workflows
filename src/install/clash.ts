/**
 * The table-name check `node strut install:workflows` runs before it writes anything
 * (RFC-0041 §6, as RFC-0034 §9 does): the package's five tables have **fixed names**, and
 * when the app already declares a table with one of them the installer **refuses**, naming the
 * clash and the fix. It never shares or overwrites that table.
 *
 * **Why refuse:** sharing the app's table would mix its rows with ours, and a second
 * `schema.create(…)` would fail at `node strut migrate`, after the install already "succeeded".
 * Refusing up front leaves the app exactly as it was.
 *
 * **What counts as declaring a table** (in every `.ts`/`.mts`/`.js`/`.mjs` file under
 * `database/migrations/` and `app/models/`, at any depth):
 * - a schema or query-builder call on it: `schema.create('workflow_runs', …)`,
 *   `schema.createTable(…)`, `schema.table(…)`, either name in `schema.rename(…)`, `db.table(…)`;
 * - a model on it: `Model('workflow_runs', …)`;
 * - raw SQL creating it: `CREATE TABLE [IF NOT EXISTS] workflow_runs` (quoted or
 *   schema-qualified too).
 *
 * Linked folders and files are followed (to a bounded depth, so a link loop ends). The package's
 * own migration is skipped, so running the installer again still changes nothing.
 * **Fail closed:** a folder, file or link that exists but can't be read refuses the install too:
 * an unchecked file could hold the clash.
 *
 * **Not covered:** names built at run time (template literals with values, string
 * concatenation) and other packages' migrations under `node_modules`. Those surface as a
 * failed `node strut migrate`, which changes nothing either.
 *
 * @module
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { TABLES } from '../names.ts'

/** The package's table names, in a fixed order. */
const TABLE_NAMES: readonly string[] = Object.values(TABLES)

/** The folders (relative to the project root) where an app declares tables. */
export const TABLE_DECLARATION_DIRS: readonly string[] = Object.freeze([
  'database/migrations',
  'app/models',
])

const SOURCE_FILE = /\.(?:[cm]?ts|[cm]?js)$/

/** How deep the scan goes below each folder (a guard against link loops, not a real limit). */
const MAX_DEPTH = 8

/** `.create('a'` / `.table('a'` / `.rename('a', 'b'`: the first one or two string arguments. */
const BUILDER_CALL =
  /\.\s*(?:create|createTable|table|rename)\s*\(\s*(['"`])([^'"`\n]+)\1(?:\s*,\s*(['"`])([^'"`\n]+)\3)?/g

/** `Model('a'`: a model class over a table. */
const MODEL_CALL = /\bModel\s*\(\s*(['"`])([^'"`\n]+)\1/g

/** `CREATE TABLE [IF NOT EXISTS] [schema.]name`, quoted with `"`, `` ` `` or `[ ]`, or bare. */
const CREATE_TABLE_SQL =
  /\bcreate\s+(?:temporary\s+|temp\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)/gi

/**
 * One table the app already declares under a name the package needs.
 *
 * @example
 * const clash: TableClash = { table: 'workflow_runs', path: 'database/migrations/2026_01_01_create_runs.ts' }
 */
export interface TableClash {
  readonly table: string
  /** The project-relative POSIX path of the file that declares it. */
  readonly path: string
}

/**
 * Thrown when the install must stop; its message says what clashed and how to fix it.
 *
 * @example
 * if (error instanceof WorkflowsInstallError) log(error.message)
 */
export class WorkflowsInstallError extends Error {
  override readonly name = 'WorkflowsInstallError'
  /** `table_clash` or `scan_failed` (stable). */
  readonly code: 'table_clash' | 'scan_failed'

  constructor(code: WorkflowsInstallError['code'], message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** `public.Workflow_Runs`, `"x"`, `` `x` ``, `[x]` → `workflow_runs`. */
function bareName(name: string): string {
  const last = name.split('.').at(-1) ?? name
  return last
    .replace(/[`"[\]]/g, '')
    .trim()
    .toLowerCase()
}

/**
 * The package's table names that `source` declares, each once, in {@link TABLES} order. Pure.
 *
 * @example
 * workflowTablesIn("schema.create('workflow_runs', (t) => {})") // ['workflow_runs']
 * workflowTablesIn("t.json('workflow_runs')") // []
 */
export function workflowTablesIn(source: string): string[] {
  const named = new Set<string>()
  for (const match of source.matchAll(BUILDER_CALL)) {
    if (match[2] !== undefined) named.add(bareName(match[2]))
    if (match[4] !== undefined) named.add(bareName(match[4]))
  }
  for (const match of source.matchAll(MODEL_CALL))
    if (match[2] !== undefined) named.add(bareName(match[2]))
  for (const match of source.matchAll(CREATE_TABLE_SQL))
    if (match[1] !== undefined) named.add(bareName(match[1]))
  return TABLE_NAMES.filter((table) => named.has(table))
}

function scanFailed(path: string, error: unknown): WorkflowsInstallError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'error'
  return new WorkflowsInstallError(
    'scan_failed',
    `install:workflows could not read ${path} (${code}) to check that the app has no table named like the workflow tables. Fix the permissions and run it again.`,
    { cause: error },
  )
}

async function entriesOf(root: string, dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(join(root, ...dir.split('/')), { withFileTypes: true })
  } catch (error) {
    // A missing folder declares nothing; any other failure is a folder we couldn't check.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw scanFailed(dir, error)
  }
}

async function scanDir(
  root: string,
  dir: string,
  skip: ReadonlySet<string>,
  depth: number,
  found: TableClash[],
  visited: Set<string> = new Set(),
): Promise<void> {
  // Each real folder once: links back to an ancestor (or to each other) can't fan the scan out.
  let real: string
  try {
    real = await realpath(join(root, ...dir.split('/')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw scanFailed(dir, error)
  }
  if (visited.has(real)) return
  visited.add(real)
  const entries = await entriesOf(root, dir)
  if (entries === undefined) return
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`
    let isDirectory = entry.isDirectory()
    if (entry.isSymbolicLink()) {
      // Follow the link: what it points at is what the migrator will load.
      try {
        isDirectory = (await stat(join(root, ...path.split('/')))).isDirectory()
      } catch (error) {
        throw scanFailed(path, error)
      }
    }
    if (isDirectory) {
      if (entry.name === 'node_modules' || depth >= MAX_DEPTH) continue
      await scanDir(root, path, skip, depth + 1, found, visited)
      continue
    }
    if (!SOURCE_FILE.test(entry.name) || skip.has(path)) continue
    let source: string
    try {
      source = await readFile(join(root, ...path.split('/')), 'utf8')
    } catch (error) {
      throw scanFailed(path, error)
    }
    for (const table of workflowTablesIn(source)) found.push({ table, path })
  }
}

/**
 * Every place the app already declares one of the package's tables, in path order. `ownPaths`
 * (the package's migration) are skipped.
 *
 * @throws WorkflowsInstallError `scan_failed` when a folder or file can't be read
 * @example
 * const clashes = await findTableClashes('/srv/shop', [MIGRATION_PATH])
 */
export async function findTableClashes(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<TableClash[]> {
  const skip = new Set(ownPaths)
  const found: TableClash[] = []
  for (const dir of TABLE_DECLARATION_DIRS) await scanDir(projectRoot, dir, skip, 0, found)
  return found
}

/**
 * Refuse the install when the app already declares one of the package's tables (fail closed).
 *
 * @throws WorkflowsInstallError `table_clash` or `scan_failed`
 * @example
 * await assertNoTableClash(ctx.projectRoot, [MIGRATION_PATH])
 */
export async function assertNoTableClash(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<void> {
  const clashes = await findTableClashes(projectRoot, ownPaths)
  const first = clashes[0]
  if (first === undefined) return
  const others = clashes
    .slice(1)
    .map((c) => `"${c.table}" in ${c.path}`)
    .join(', ')
  throw new WorkflowsInstallError(
    'table_clash',
    `install:workflows stopped: the app already has a table "${first.table}" (${first.path}). The workflow table names are fixed; rename the app's table, then run the install again. Nothing was changed.${others === '' ? '' : ` Also: ${others}.`}`,
  )
}

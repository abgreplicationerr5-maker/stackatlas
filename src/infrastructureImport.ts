import { contextLimit, resourceNameLimit, shortTextLimit, type Database, type Project, type Resource, type Service } from './model'

export const infrastructureFileLimit = 1024 * 1024
export const infrastructureNodeLimit = 100
const portLimit = 20

export type NodeSpec = { name: string; ports?: string[]; tables?: string[] } & (
  | { kind: 'service'; serviceType: Service['serviceType'] }
  | { kind: 'database'; engine: Database['engine'] }
)
export type InfrastructureErrorCode = 'file-size' | 'syntax' | 'format' | 'empty' | 'node-limit'

export class InfrastructureImportError extends Error {
  constructor(readonly code: InfrastructureErrorCode) { super(code) }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function name(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && value.length <= resourceNameLimit && pattern.test(value) ? value : undefined
}

function terraformResource(type: unknown, label: string): NodeSpec | undefined {
  switch (type) {
    case 'aws_db_instance':
    case 'aws_rds_cluster':
      return { kind: 'database', name: label, engine: 'Other' }
    case 'aws_dynamodb_table':
    case 'google_sql_database_instance':
    case 'azurerm_mssql_database':
      return { kind: 'database', name: label, engine: 'Other' }
    case 'aws_elasticache_cluster':
    case 'aws_elasticache_replication_group':
    case 'google_redis_instance':
    case 'azurerm_redis_cache':
      return { kind: 'service', name: label, serviceType: 'Cache' }
    case 'aws_lambda_function':
    case 'google_cloudfunctions2_function':
    case 'azurerm_linux_function_app':
    case 'azurerm_windows_function_app':
      return { kind: 'service', name: label, serviceType: 'Worker' }
    case 'aws_ecs_service':
    case 'google_cloud_run_v2_service':
    case 'azurerm_container_app':
      return { kind: 'service', name: label, serviceType: 'API' }
    default:
      return undefined
  }
}

/** Read configuration labels only; never copy values from state instances, outputs or provider fields. */
export function parseTerraformState(text: string): NodeSpec[] {
  if (new TextEncoder().encode(text).byteLength > infrastructureFileLimit) throw new InfrastructureImportError('file-size')
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new InfrastructureImportError('syntax') }
  const state = object(parsed)
  if (state?.version !== 4 || !Array.isArray(state.resources)) throw new InfrastructureImportError('format')

  const nodes: NodeSpec[] = []
  const seen = new Set<string>()
  for (const raw of state.resources) {
    const resource = object(raw)
    if (resource?.mode !== 'managed' || typeof resource.type !== 'string') continue
    const label = name(resource.name, /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
    if (!label) continue
    const spec = terraformResource(resource.type, label)
    if (!spec) continue
    // A module address distinguishes declarations during parsing only. Do not
    // include it (or instance keys) in the preview or saved resource records.
    const moduleAddress = typeof resource.module === 'string' ? resource.module : ''
    const key = JSON.stringify([moduleAddress, resource.type, label])
    if (seen.has(key)) continue
    seen.add(key)
    nodes.push(spec)
    if (nodes.length > infrastructureNodeLimit) throw new InfrastructureImportError('node-limit')
  }
  if (!nodes.length) throw new InfrastructureImportError('empty')
  return nodes
}

/** Format a port as `published:target`, without host addresses. Ports set through variables are left out. */
function portLabel(target: string, published = '', protocol = ''): string | undefined {
  const valid = (value: string) => {
    if (!/^\d{1,5}(?:-\d{1,5})?$/.test(value)) return false
    const [first, last = first] = value.split('-').map(Number)
    return first > 0 && first <= last && last <= 65535
  }
  if (!valid(target) || !/^(?:tcp|udp|sctp)?$/i.test(protocol)) return undefined
  return (valid(published) ? `${published}:` : '') + target + (/^(?:udp|sctp)$/i.test(protocol) ? `/${protocol.toLowerCase()}` : '')
}

/** Read `[[host:]published:]target[/protocol]`. */
function shortPort(value: string): string | undefined {
  const [ports, protocol] = value.split('/')
  const [target, published] = ports.split(':').reverse()
  return portLabel(target, published, protocol)
}

function withPorts(node: NodeSpec, labels: (string | undefined)[]): NodeSpec {
  const ports = [...new Set(labels.filter((label) => label !== undefined))].slice(0, portLimit)
  return ports.length ? { ...node, ports } : node
}

/** Inspect only direct YAML mappings. Aliases, environment, commands, and external includes are never resolved. */
export async function parseCompose(text: string): Promise<NodeSpec[]> {
  if (new TextEncoder().encode(text).byteLength > infrastructureFileLimit) throw new InfrastructureImportError('file-size')
  const { isMap, isScalar, isSeq, parseDocument } = await import('yaml')
  let document: ReturnType<typeof parseDocument>
  try { document = parseDocument(text, { version: '1.2', schema: 'core', stringKeys: true }) }
  catch { throw new InfrastructureImportError('syntax') }
  if (document.errors.length) throw new InfrastructureImportError('syntax')
  const root = document.contents
  if (!isMap(root)) throw new InfrastructureImportError('format')
  const services = root.get('services', true)
  if (!isMap(services)) throw new InfrastructureImportError('format')
  const nodes: NodeSpec[] = []
  for (const { key, value } of services.items) {
    const label = isScalar(key) ? name(key.value, /^[a-zA-Z0-9._-]+$/) : undefined
    if (!label || !isMap(value)) continue
    const image = value.get('image')
    const data = typeof image === 'string' ? dataImages.get(officialImage(image)) : undefined
    const list = value.get('ports', true)
    const ports = isSeq(list) ? list.items.map((item) => {
      if (isScalar(item)) return shortPort(String(item.value))
      if (!isMap(item)) return undefined
      const [target, published, protocol] = ['target', 'published', 'protocol'].map((key) => String(item.get(key) ?? ''))
      return portLabel(target, published, protocol)
    }) : []
    nodes.push(withPorts(data ? { ...data, name: label } : { kind: 'service', name: label, serviceType: 'API' }, ports))
    if (nodes.length > infrastructureNodeLimit) throw new InfrastructureImportError('node-limit')
  }
  if (!nodes.length) throw new InfrastructureImportError('empty')
  return nodes
}

/** Name of a Docker official image without its tag, or the full repository path of any other image. */
function officialImage(image: string): string {
  return image.replace(/@.*$/, '').replace(/:[^/]*$/, '').replace(/^docker\.io\//, '').replace(/^library\//, '')
}

const dataImages = new Map<string, NodeSpec>([
  ['postgres', { kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' }],
  ['mysql', { kind: 'database', name: 'MySQL', engine: 'MySQL' }],
  ['mariadb', { kind: 'database', name: 'MariaDB', engine: 'MariaDB' }],
  ['mongo', { kind: 'database', name: 'MongoDB', engine: 'MongoDB' }],
  ['redis', { kind: 'service', name: 'Redis', serviceType: 'Cache' }],
])

const stackImages = new Map<string, string>([
  ['node', 'Node.js'], ['oven/bun', 'Bun'], ['denoland/deno', 'Deno'], ['python', 'Python'], ['golang', 'Go'],
  ['rust', 'Rust'], ['ruby', 'Ruby'], ['php', 'PHP'], ['composer', 'PHP'], ['eclipse-temurin', 'Java'],
  ['openjdk', 'Java'], ['maven', 'Java'], ['gradle', 'Java'], ['elixir', 'Elixir'],
  ['mcr.microsoft.com/dotnet/sdk', '.NET'], ['mcr.microsoft.com/dotnet/aspnet', '.NET'],
  ['mcr.microsoft.com/dotnet/runtime', '.NET'], ['nginx', 'Nginx'], ['httpd', 'Apache'], ['caddy', 'Caddy'],
])

type Detected = { stack: string; nodes: NodeSpec[]; projectName?: string }

/**
 * Frameworks and ORMs become the project's stack label; database technologies
 * and service SDKs become linked resources. Maps (not plain objects) so a
 * dependency named e.g. `constructor` cannot resolve to a property inherited
 * from Object.prototype; unknown dependencies are simply ignored.
 */
const stackPackages = new Map<string, string>([
  ['next', 'Next.js'], ['react', 'React'], ['vue', 'Vue'], ['nuxt', 'Nuxt'], ['@angular/core', 'Angular'],
  ['svelte', 'Svelte'], ['@sveltejs/kit', 'SvelteKit'], ['express', 'Express'], ['fastify', 'Fastify'],
  ['@nestjs/core', 'NestJS'], ['hono', 'Hono'], ['astro', 'Astro'], ['remix', 'Remix'], ['@remix-run/node', 'Remix'],
  ['react-native', 'React Native'], ['electron', 'Electron'], ['vite', 'Vite'], ['typescript', 'TypeScript'],
  // ORMs describe how the project talks to a database, not a database itself.
  ['prisma', 'Prisma'], ['@prisma/client', 'Prisma'], ['drizzle-orm', 'Drizzle ORM'],
])

const packageNodes = new Map<string, NodeSpec>([
  ['pg', { kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' }],
  ['mysql2', { kind: 'database', name: 'MySQL', engine: 'MySQL' }],
  ['mariadb', { kind: 'database', name: 'MariaDB', engine: 'MariaDB' }],
  ['mongoose', { kind: 'database', name: 'MongoDB', engine: 'MongoDB' }],
  ['mongodb', { kind: 'database', name: 'MongoDB', engine: 'MongoDB' }],
  ['better-sqlite3', { kind: 'database', name: 'SQLite', engine: 'SQLite' }],
  ['sqlite3', { kind: 'database', name: 'SQLite', engine: 'SQLite' }],
  ['@supabase/supabase-js', { kind: 'database', name: 'Supabase', engine: 'Supabase' }],
  ['redis', { kind: 'service', name: 'Redis', serviceType: 'Cache' }],
  ['ioredis', { kind: 'service', name: 'Redis', serviceType: 'Cache' }],
  ['@upstash/redis', { kind: 'service', name: 'Upstash Redis', serviceType: 'Cache' }],
  ['bullmq', { kind: 'service', name: 'BullMQ', serviceType: 'Worker' }],
  ['stripe', { kind: 'service', name: 'Stripe', serviceType: 'API' }],
  ['@clerk/nextjs', { kind: 'service', name: 'Clerk', serviceType: 'API' }],
  ['@clerk/clerk-react', { kind: 'service', name: 'Clerk', serviceType: 'API' }],
  ['resend', { kind: 'service', name: 'Resend', serviceType: 'API' }],
  ['@sendgrid/mail', { kind: 'service', name: 'SendGrid', serviceType: 'API' }],
  ['twilio', { kind: 'service', name: 'Twilio', serviceType: 'API' }],
  ['openai', { kind: 'service', name: 'OpenAI', serviceType: 'API' }],
  ['@anthropic-ai/sdk', { kind: 'service', name: 'Anthropic', serviceType: 'API' }],
  ['@sentry/node', { kind: 'service', name: 'Sentry', serviceType: 'API' }],
  ['firebase', { kind: 'service', name: 'Firebase', serviceType: 'API' }],
  ['firebase-admin', { kind: 'service', name: 'Firebase', serviceType: 'API' }],
])

/** Key-name prefixes only; values from an env file are never read or stored. */
const envPrefixes: [RegExp, NodeSpec][] = [
  [/^(DATABASE_URL|POSTGRES_|PGHOST|PGDATABASE)/, { kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' }],
  [/^MYSQL_/, { kind: 'database', name: 'MySQL', engine: 'MySQL' }],
  [/^(MONGODB_|MONGO_)/, { kind: 'database', name: 'MongoDB', engine: 'MongoDB' }],
  [/^SUPABASE_/, { kind: 'database', name: 'Supabase', engine: 'Supabase' }],
  [/^(REDIS_|UPSTASH_REDIS_)/, { kind: 'service', name: 'Redis', serviceType: 'Cache' }],
  [/^STRIPE_/, { kind: 'service', name: 'Stripe', serviceType: 'API' }],
  [/^(CLERK_|NEXT_PUBLIC_CLERK_)/, { kind: 'service', name: 'Clerk', serviceType: 'API' }],
  [/^RESEND_/, { kind: 'service', name: 'Resend', serviceType: 'API' }],
  [/^SENDGRID_/, { kind: 'service', name: 'SendGrid', serviceType: 'API' }],
  [/^TWILIO_/, { kind: 'service', name: 'Twilio', serviceType: 'API' }],
  [/^OPENAI_/, { kind: 'service', name: 'OpenAI', serviceType: 'API' }],
  [/^ANTHROPIC_/, { kind: 'service', name: 'Anthropic', serviceType: 'API' }],
  [/^AWS_/, { kind: 'service', name: 'AWS', serviceType: 'API' }],
  [/^S3_/, { kind: 'service', name: 'S3', serviceType: 'API' }],
  [/^VERCEL(?:_|$)/, { kind: 'service', name: 'Vercel', serviceType: 'API' }],
  [/^SENTRY_/, { kind: 'service', name: 'Sentry', serviceType: 'API' }],
  [/^FIREBASE_/, { kind: 'service', name: 'Firebase', serviceType: 'API' }],
]

function dedupe(nodes: NodeSpec[]): NodeSpec[] {
  const seen = new Set<string>()
  return nodes.filter((node) => {
    const key = `${node.kind}:${node.name}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function checkSize(text: string) {
  if (new TextEncoder().encode(text).byteLength > infrastructureFileLimit) throw new InfrastructureImportError('file-size')
}

/**
 * Join stack labels within the project schema's short-text limit, so the
 * preview only ever shows a stack value that saving will accept. Labels that
 * do not fit are summarized as "+ more" instead of failing the save.
 */
function stackLabel(labels: string[]): string {
  const unique = [...new Set(labels)]
  const joined = unique.join(' + ')
  if (joined.length <= shortTextLimit) return joined
  const suffix = ' + more'
  const kept: string[] = []
  for (const label of unique) {
    const candidate = [...kept, label].join(' + ')
    if (candidate.length + suffix.length > shortTextLimit) break
    kept.push(label)
  }
  return kept.length ? `${kept.join(' + ')}${suffix}` : 'Node.js'
}

/** Read dependency names only; scripts, versions and registry URLs are never copied. */
export function parsePackageJson(text: string): Detected {
  checkSize(text)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new InfrastructureImportError('syntax') }
  const pkg = object(parsed)
  if (!pkg) throw new InfrastructureImportError('format')
  const deps = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const group = object(pkg[field])
    if (group) for (const dep of Object.keys(group)) deps.add(dep)
  }
  if (!deps.size && typeof pkg.name !== 'string') throw new InfrastructureImportError('format')
  const stack = [...deps].map((dep) => stackPackages.get(dep)).filter((label) => label !== undefined)
  const nodes = dedupe([...deps].map((dep) => packageNodes.get(dep)).filter((node) => node !== undefined))
  if (!stack.length && !nodes.length) throw new InfrastructureImportError('empty')
  const rawName = typeof pkg.name === 'string' ? pkg.name.replace(/^@[^/]+\//, '') : ''
  const projectName = name(rawName, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
  return { stack: stack.length ? stackLabel(stack) : 'Node.js', nodes, projectName }
}

/** Read key names only: each line is cut at the first `=` and the value is discarded unread. */
export function parseEnvExample(text: string): Detected {
  checkSize(text)
  const nodes: NodeSpec[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)
    if (!match) continue
    const spec = envPrefixes.find(([pattern]) => pattern.test(match[1]))?.[1]
    if (spec) nodes.push(spec)
  }
  const unique = dedupe(nodes)
  if (!unique.length) throw new InfrastructureImportError('empty')
  return { stack: 'Node.js', nodes: unique }
}

/** Join continued lines and drop comments and heredoc bodies, which may contain text that looks like an instruction. */
function dockerInstructions(text: string): string[] {
  const escape = /^\s*#\s*escape\s*=\s*`/im.test(text.split(/\r?\n/, 3).join('\n')) ? '`' : '\\'
  const instructions: string[] = []
  let current = ''
  let heredocs: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (heredocs.length) {
      if (line.replace(/^\t+/, '') === heredocs[0]) heredocs.shift()
      continue
    }
    if (/^\s*(?:#|$)/.test(line)) continue
    const trimmed = line.trim()
    if (trimmed.endsWith(escape)) {
      current += trimmed.slice(0, -1) + ' '
      continue
    }
    current += trimmed
    instructions.push(current)
    if (/^(?:RUN|COPY|ADD)\s/i.test(current)) {
      heredocs = [...current.matchAll(/(?<!<)<<-?(["']?)([A-Za-z_]\w*)\1/g)].map((match) => match[2])
    }
    current = ''
  }
  if (current) instructions.push(current)
  return instructions
}

/** Read FROM and EXPOSE only; build arguments, environment, labels and commands are never copied. */
export function parseDockerfile(text: string): Detected {
  checkSize(text)
  type Stage = { image: string; ports: (string | undefined)[] }
  const stages = new Map<string, Stage>()
  const labels: string[] = []
  let last: Stage | undefined
  for (const instruction of dockerInstructions(text)) {
    const [keyword, ...words] = instruction.split(/\s+/)
    if (/^FROM$/i.test(keyword)) {
      const [image, as, alias] = words.filter((word) => !word.startsWith('--'))
      if (!image) throw new InfrastructureImportError('syntax')
      // A stage built on an earlier one keeps its base image and exposed ports.
      const parent = stages.get(image.toLowerCase())
      last = parent ? { image: parent.image, ports: [...parent.ports] } : { image: officialImage(image), ports: [] }
      if (/^as$/i.test(as ?? '') && alias) stages.set(alias.toLowerCase(), last)
      const label = stackImages.get(last.image)
      if (label) labels.push(label)
    } else if (/^EXPOSE$/i.test(keyword)) {
      if (!last) continue
      for (const word of words) {
        if (last.ports.length >= portLimit) break
        const port = shortPort(word)
        if (port && !last.ports.includes(port)) last.ports.push(port)
      }
    }
  }
  if (!last) throw new InfrastructureImportError('format')
  const node = dataImages.get(last.image) ?? { kind: 'service', name: 'Docker container', serviceType: 'API' }
  return { stack: labels.length ? stackLabel(labels) : 'Docker', nodes: [withPorts(node, last.ports)] }
}

function prismaEngine(provider: string): Database['engine'] {
  switch (provider.toLowerCase()) {
    case 'postgresql':
    case 'postgres':
    case 'cockroachdb':
      return 'PostgreSQL'
    case 'mysql':
      return 'MySQL'
    case 'sqlite':
      return 'SQLite'
    case 'mongodb':
      return 'MongoDB'
    default:
      return 'Other'
  }
}

function ormUrlEngine(text: string): Database['engine'] | undefined {
  if (/\b(?:postgresql|postgres|psycopg|asyncpg)\b/i.test(text)) return 'PostgreSQL'
  if (/\b(?:mysql|pymysql|mysqldb)\b/i.test(text)) return 'MySQL'
  if (/\b(?:sqlite|aiosqlite)\b/i.test(text)) return 'SQLite'
  if (/\b(?:mongodb|pymongo|motor)\b/i.test(text)) return 'MongoDB'
  return undefined
}

function withTables(engine: Database['engine'], tables: string[]): NodeSpec {
  const unique: string[] = []
  // Leave space in saved notes for the translated label and truncation marker.
  let remaining = contextLimit - 100
  for (const table of new Set(tables)) {
    if (unique.length >= infrastructureNodeLimit || table.length + 2 > remaining) {
      unique.push('…')
      break
    }
    unique.push(table)
    remaining -= table.length + 2
  }
  return unique.length
    ? { kind: 'database', name: engine, engine, tables: unique }
    : { kind: 'database', name: engine, engine }
}

/** Read Prisma datasource provider and model names only; field attributes, URLs and credentials are never stored. */
export function parsePrismaSchema(text: string): Detected {
  checkSize(text)
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\r\n]*/g, '')
  const dsMatch = /\bdatasource\s+[A-Za-z_]\w*\s*\{([\s\S]*?)\}/.exec(stripped)
  const providerMatch = dsMatch ? /\bprovider\s*=\s*["']([^"']+)["']/.exec(dsMatch[1]) : undefined
  const models: string[] = []
  for (const match of stripped.matchAll(/\bmodel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    const modelName = name(match[1], /^[A-Za-z_][A-Za-z0-9_]*$/)
    if (modelName) models.push(modelName)
  }
  if (!dsMatch && !models.length) throw new InfrastructureImportError('format')
  const engine = providerMatch ? prismaEngine(providerMatch[1]) : 'Other'
  if (!providerMatch && !models.length) throw new InfrastructureImportError('empty')
  return { stack: 'Prisma', nodes: [withTables(engine, models)] }
}

/** Read Drizzle ORM dialect and table names only; column definitions and connection strings are never stored. */
export function parseDrizzleSchema(text: string): Detected {
  checkSize(text)
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\r\n]*/g, '')
  let engine: Database['engine'] | undefined
  if (/drizzle-orm\/pg-core|\bpgTable\s*\(|\bpgSchema\s*\(/.test(stripped)) engine = 'PostgreSQL'
  else if (/drizzle-orm\/mysql-core|\bmysqlTable\s*\(|\bmysqlSchema\s*\(/.test(stripped)) engine = 'MySQL'
  else if (/drizzle-orm\/sqlite-core|\bsqliteTable\s*\(/.test(stripped)) engine = 'SQLite'

  const tables: string[] = []
  for (const match of stripped.matchAll(/\b(?:pgTable|mysqlTable|sqliteTable)\s*\(\s*['"`]([a-zA-Z0-9_-]+)['"`]/g)) {
    const tableName = name(match[1], /^[a-zA-Z0-9_-]+$/)
    if (tableName) tables.push(tableName)
  }
  for (const match of stripped.matchAll(/\.table\s*\(\s*['"`]([a-zA-Z0-9_-]+)['"`]/g)) {
    const tableName = name(match[1], /^[a-zA-Z0-9_-]+$/)
    if (tableName) tables.push(tableName)
  }
  if (!engine && !tables.length) throw new InfrastructureImportError('format')
  if (!tables.length && !/drizzle-orm\/(?:pg|mysql|sqlite)-core/.test(stripped)) throw new InfrastructureImportError('empty')
  return { stack: 'Drizzle ORM', nodes: [withTables(engine ?? 'Other', tables)] }
}

/** Read SQLAlchemy engine hints and model/table names only; column defaults and connection URLs are never stored. */
export function parseSqlAlchemyModels(text: string): Detected {
  checkSize(text)
  const stripped = text.replace(/#[^\r\n]*/g, '')
  const hasSqlAlchemy = /\b(?:sqlalchemy|sqlmodel|DeclarativeBase|__tablename__|db\.Model)\b/.test(stripped)
  const tables: string[] = []

  const classRegex = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*:/g
  const classMatches = [...stripped.matchAll(classRegex)]
  for (let i = 0; i < classMatches.length; i++) {
    const match = classMatches[i]
    const className = match[1]
    const bases = match[2]
    if (!/\b(?:Base|DeclarativeBase|db\.Model|SQLModel)\b/.test(bases)) continue
    const start = (match.index ?? 0) + match[0].length
    const end = i + 1 < classMatches.length ? (classMatches[i + 1].index ?? stripped.length) : stripped.length
    const body = stripped.slice(start, end)
    const tblMatch = /\b__tablename__\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/.exec(body)
    if (!tblMatch && /\bDeclarativeBase\b/.test(bases)) continue
    const tableName = name(tblMatch ? tblMatch[1] : className, /^[a-zA-Z0-9_-]+$/)
    if (tableName) tables.push(tableName)
  }
  for (const match of stripped.matchAll(/\bTable\s*\(\s*['"]([a-zA-Z0-9_-]+)['"]/g)) {
    const tableName = name(match[1], /^[a-zA-Z0-9_-]+$/)
    if (tableName) tables.push(tableName)
  }

  const engine = ormUrlEngine(stripped)
  if (!hasSqlAlchemy && !tables.length) throw new InfrastructureImportError('format')
  if (!tables.length && !engine) throw new InfrastructureImportError('empty')
  return { stack: 'SQLAlchemy', nodes: [withTables(engine ?? 'Other', tables)] }
}

/** Route by the first declaration, so Compose environment entries stay inside YAML. */
export async function parsePastedInfrastructure(text: string): Promise<Detected> {
  checkSize(text)
  const first = text.split(/\r?\n/).find((line) => /^\s*[^#\s]/.test(line))?.trimStart()
  if (!first) throw new InfrastructureImportError('empty')
  if (first.startsWith('{')) return parsePackageJson(text)
  if (/^(?:export\s+)?[\w]+\s*=/.test(first)) return parseEnvExample(text)
  if (/^(?:FROM|ARG)\s+[^:\s]/i.test(first) && !/^from\s+[\w.]+\s+import\s/.test(first)) return parseDockerfile(text)
  if (/^[\w.-]+\s*:/.test(first)) return { stack: 'Docker Compose', nodes: await parseCompose(text) }
  if (/\b(?:datasource|generator)\s+[A-Za-z_]\w*\s*\{|\bmodel\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/.test(text)) {
    return parsePrismaSchema(text)
  }
  if (/drizzle-orm\/(?:pg|mysql|sqlite)-core|\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/.test(text)) {
    return parseDrizzleSchema(text)
  }
  if (/\b__tablename__\b|\bfrom\s+sqlalchemy\b|\bimport\s+sqlalchemy\b|\bclass\s+\w+\([^)]*(?:Base|DeclarativeBase|db\.Model|SQLModel)[^)]*\)\s*:/.test(text)) {
    return parseSqlAlchemyModels(text)
  }
  return { stack: 'Docker Compose', nodes: await parseCompose(text) }
}

export async function readInfrastructureFile(file: File) {
  if (file.size > infrastructureFileLimit) throw new InfrastructureImportError('file-size')
  const filename = file.name.toLowerCase()
  if (filename.endsWith('.tfstate')) {
    return { stack: 'Terraform', nodes: parseTerraformState(await file.text()), projectName: undefined } as const
  }
  if (filename.endsWith('.prisma')) return parsePrismaSchema(await file.text())
  if (/\.(?:ts|tsx|js|jsx|mts|cts)$/.test(filename)) return parseDrizzleSchema(await file.text())
  if (filename.endsWith('.py')) return parseSqlAlchemyModels(await file.text())
  if (/^(?:dockerfile|containerfile)(?:\..+)?$|\.dockerfile$/.test(filename)) return { ...parseDockerfile(await file.text()), projectName: undefined }
  if (/\.ya?ml$/.test(filename)) {
    return { stack: 'Docker Compose', nodes: await parseCompose(await file.text()), projectName: undefined } as const
  }
  if (filename === 'package.json') return parsePackageJson(await file.text())
  if (filename === '.env.example' || filename === '.env.sample' || filename === 'env.example') {
    return parseEnvExample(await file.text())
  }
  throw new InfrastructureImportError('format')
}

export function makeInfrastructureMembers(
  nodes: readonly NodeSpec[],
  environment: Service['environment'],
  portsNote = (ports: string) => `Ports: ${ports}`,
  tablesNote = (tables: string) => `Tables: ${tables}`,
): (Database | Service)[] {
  return nodes.map(({ ports, tables, ...node }) => {
    const parts: string[] = []
    if (ports?.length) parts.push(portsNote(ports.join(', ')))
    if (tables?.length) parts.push(tablesNote(tables.join(', ')))
    return {
      ...node, id: crypto.randomUUID(), notes: parts.join(' · '), environment, status: 'Paused', subscriptionIds: [],
    }
  })
}

export function makeInfrastructureResources(
  nodes: readonly NodeSpec[], projectName: string, stack: string, environment: Service['environment'],
  portsNote?: (ports: string) => string,
  tablesNote?: (tables: string) => string,
): Resource[] {
  const members = makeInfrastructureMembers(nodes, environment, portsNote, tablesNote)
  const project: Project = {
    kind: 'project', id: crypto.randomUUID(), name: projectName, notes: '', repository: '',
    stack, status: 'Paused', nextSteps: '', subscriptionIds: [],
    databaseIds: members.filter((member) => member.kind === 'database').map(({ id }) => id),
    serviceIds: members.filter((member) => member.kind === 'service').map(({ id }) => id),
  }
  return [project, ...members]
}

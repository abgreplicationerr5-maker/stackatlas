import test from 'node:test'
import assert from 'node:assert/strict'
import { infrastructureFileLimit, makeInfrastructureResources, parseCompose, parseDockerfile, parseDrizzleSchema, parseEnvExample, parsePackageJson, parsePastedInfrastructure, parsePrismaSchema, parseSqlAlchemyModels, parseTerraformState, readInfrastructureFile } from '../src/infrastructureImport'
import { exportSchema } from '../src/model'

const redact = 'SHOULD_NOT_APPEAR'
const input = (resources: unknown[]) => JSON.stringify({ version: 4, outputs: { token: { value: redact } }, resources })

test('Terraform import maps only managed resource labels and known types', () => {
  const values = parseTerraformState(input([
    { mode: 'managed', type: 'aws_db_instance', name: 'primary', module: redact, provider: redact, instances: [{ attributes: { password: redact } }] },
    { mode: 'managed', type: 'aws_db_instance', name: 'primary', module: redact },
    { mode: 'managed', type: 'google_cloud_run_v2_service', name: 'frontend' },
    { mode: 'data', type: 'aws_db_instance', name: 'external' },
    { mode: 'managed', type: 'random_password', name: 'credential' },
    { mode: 'managed', type: 'aws_db_instance', name: 'foo/path' },
  ]))
  assert.deepEqual(values, [
    { kind: 'database', engine: 'Other', name: 'primary' },
    { kind: 'service', serviceType: 'API', name: 'frontend' },
  ])
  const resources = makeInfrastructureResources(values, 'Sample', 'Terraform', 'Staging')
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
  assert.ok(!JSON.stringify(resources).includes(redact))
  assert.equal(new Set(resources.map(({ id }) => id)).size, 3)
})

test('malformed, unsupported, empty and oversized states fail with safe categories', () => {
  assert.throws(() => parseTerraformState('{'), { code: 'syntax' })
  assert.throws(() => parseTerraformState('{"version":3,"resources":[]}'), { code: 'format' })
  assert.throws(() => parseTerraformState(input([])), { code: 'empty' })
  assert.throws(() => parseTerraformState('ž'.repeat(infrastructureFileLimit / 2 + 1)), { code: 'file-size' })
  assert.throws(() => parseTerraformState(input(Array.from({ length: 101 }, (_, index) => ({
    mode: 'managed', type: 'aws_db_instance', name: 'db' + index,
  })))), { code: 'node-limit' })
})

test('Compose preview links ordinary services and classifies common official images without copying their configuration', async () => {
  const values = await parseCompose(`
include: [not-read.yaml]
x-shared: &shared
  environment: { TOKEN: SHOULD_NOT_APPEAR }
services:
  pg: { image: "docker.io/library/postgres:16", environment: { PASSWORD: SHOULD_NOT_APPEAR } }
  cache: { image: "redis:7" }
  app:
    <<: *shared
    image: "internal.example/my-image"
    entrypoint: [sh, -c, SHOULD_NOT_APPEAR]
  alias-only: *shared
`)
  assert.deepEqual(values, [
    { kind: 'database', engine: 'PostgreSQL', name: 'pg' },
    { kind: 'service', serviceType: 'Cache', name: 'cache' },
    { kind: 'service', serviceType: 'API', name: 'app' },
  ])
  const entries = makeInfrastructureResources(values, 'Sample', 'Docker Compose', 'Local')
  assert.ok(entries.every(({ status }) => status === 'Paused'))
  assert.ok(!JSON.stringify(entries).includes(redact))
  assert.ok(!JSON.stringify(entries).includes('internal.example'))
})
test('Compose rejects invalid shapes and does not resolve service aliases', async () => {
  await assert.rejects(() => parseCompose('services: [foo]'), { code: 'format' })
  await assert.rejects(() => parseCompose('x: &x {web: {}}\nservices: *x'), { code: 'format' })
  await assert.rejects(() => parseCompose('services: {'), { code: 'syntax' })
  await assert.rejects(() => parseCompose('services: {a: {}, a: {}}'), { code: 'syntax' })
  await assert.rejects(() => parseCompose('services: {}'), { code: 'empty' })
})
test('File reading rejects unsupported extensions and checks byte size before reading', async () => {
  const input = { name: 'large.tfstate', size: infrastructureFileLimit + 1, text: () => assert.fail('must not read the file') }
  await assert.rejects(() => readInfrastructureFile(input as unknown as File), { code: 'file-size' })
  await assert.rejects(() => readInfrastructureFile(new File(['{}'], 'backup.json')), { code: 'format' })
})

test('Compose retains dotted names, including numeric-looking YAML keys, as linked nodes', async () => {
  const values = await parseCompose('services: {web.frontend: {}, _proxy: {}, 01: {}, bad/path: {}}')
  assert.deepEqual(values.map(({ name }) => name), ['web.frontend', '_proxy', '01'])
  const [project, ...services] = makeInfrastructureResources(values, 'Sample', 'Docker Compose', 'Local')
  assert.equal(project.kind, 'project')
  assert.deepEqual(project.serviceIds, services.map(({ id }) => id))
})

test('Terraform deduplicates within one module without merging names across modules or retaining their addresses', () => {
  const resource = { mode: 'managed', type: 'aws_db_instance', name: 'main' }
  const east = { ...resource, module: 'module.east' }
  const west = { ...resource, module: 'module.west' }
  const values = parseTerraformState(input([east, west, east, resource, resource]))
  assert.deepEqual(values, Array.from({ length: 3 }, () => ({ kind: 'database', engine: 'Other', name: 'main' })))
  const [project, ...databases] = makeInfrastructureResources(values, 'Sample', 'Terraform', 'Staging')
  assert.equal(project.kind, 'project')
  assert.deepEqual(project.databaseIds, databases.map(({ id }) => id))
  assert.equal(new Set(project.databaseIds).size, 3)
  assert.ok(!JSON.stringify([project, ...databases]).includes('module.'))
})

test('package.json detection maps frameworks to the stack and SDKs to linked resources', () => {
  const detected = parsePackageJson(JSON.stringify({
    name: '@acme/shop-web',
    scripts: { postinstall: redact },
    dependencies: {
      next: '15.0.0', react: '19.0.0', '@prisma/client': '6.0.0', stripe: '17.0.0',
      ioredis: '5.0.0', bullmq: '5.0.0', 'left-pad': '1.0.0',
    },
    devDependencies: { prisma: '6.0.0', typescript: '5.0.0' },
  }))
  assert.equal(detected.projectName, 'shop-web')
  assert.equal(detected.stack, 'Next.js + React + Prisma + TypeScript')
  assert.deepEqual(detected.nodes, [
    { kind: 'service', name: 'Stripe', serviceType: 'API' },
    { kind: 'service', name: 'Redis', serviceType: 'Cache' },
    { kind: 'service', name: 'BullMQ', serviceType: 'Worker' },
  ])
  const resources = makeInfrastructureResources(detected.nodes, detected.projectName!, detected.stack, 'Local')
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
  assert.ok(!JSON.stringify(resources).includes(redact))
  assert.throws(() => parsePackageJson('{'), { code: 'syntax' })
  assert.throws(() => parsePackageJson('{"dependencies":{"left-pad":"1.0.0"}}'), { code: 'empty' })
})

test('package.json detection ignores dependencies named like inherited Object properties', () => {
  // Raw JSON so `__proto__` is an own key, as it would be in a real file.
  const detected = parsePackageJson(
    '{"name":"api","dependencies":{"constructor":"1.0.0","toString":"1.0.0","hasOwnProperty":"1.0.0","__proto__":"1.0.0","express":"4.0.0","pg":"8.0.0"}}',
  )
  assert.equal(detected.stack, 'Express')
  assert.deepEqual(detected.nodes, [{ kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' }])
  const resources = makeInfrastructureResources(detected.nodes, detected.projectName!, detected.stack, 'Local')
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
  // Unknown dependencies alone are left alone, not turned into resources.
  assert.throws(() => parsePackageJson('{"dependencies":{"constructor":"1.0.0"}}'), { code: 'empty' })
})

test('package.json detection shows ORMs in the stack and reserves database nodes for database technologies', () => {
  const drizzle = parsePackageJson(JSON.stringify({
    name: 'api',
    dependencies: { 'drizzle-orm': '0.44.0', pg: '8.0.0' },
  }))
  assert.equal(drizzle.stack, 'Drizzle ORM')
  assert.deepEqual(drizzle.nodes, [{ kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' }])

  const prisma = parsePackageJson(JSON.stringify({
    name: 'api',
    dependencies: { '@prisma/client': '6.0.0', pg: '8.0.0' },
    devDependencies: { prisma: '6.0.0' },
  }))
  assert.equal(prisma.stack, 'Prisma')
  assert.deepEqual(prisma.nodes, [{ kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' }])

  // An ORM on its own still lands in the stack, without inventing a database.
  const ormOnly = parsePackageJson(JSON.stringify({ name: 'api', dependencies: { 'drizzle-orm': '0.44.0' } }))
  assert.equal(ormOnly.stack, 'Drizzle ORM')
  assert.deepEqual(ormOnly.nodes, [])
})

test('package.json detection keeps the stack label within the saved-project limit', () => {
  // Enough recognized dependencies that joining every label would exceed the
  // 160-character stack limit: the preview must still show a stack value that
  // saving accepts, instead of failing only when the import is saved.
  const detected = parsePackageJson(JSON.stringify({
    name: 'kitchen-sink',
    dependencies: {
      next: '15.0.0', react: '19.0.0', vue: '3.0.0', nuxt: '3.0.0', '@angular/core': '19.0.0',
      svelte: '5.0.0', '@sveltejs/kit': '2.0.0', express: '4.0.0', fastify: '5.0.0',
      '@nestjs/core': '11.0.0', hono: '4.0.0', astro: '5.0.0', remix: '2.0.0',
      'react-native': '0.79.0', electron: '35.0.0', vite: '6.0.0', typescript: '5.0.0',
      prisma: '6.0.0', 'drizzle-orm': '0.44.0', pg: '8.0.0',
    },
  }))
  assert.ok(detected.stack.length <= 160, `stack label is ${detected.stack.length} characters`)
  assert.ok(detected.stack.endsWith(' + more'))
  const resources = makeInfrastructureResources(detected.nodes, detected.projectName!, detected.stack, 'Local')
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
})

test('.env.example detection reads key names only and never values', () => {
  const detected = parseEnvExample([
    '# copy to .env',
    `DATABASE_URL=postgres://user:${redact}@db.example/app`,
    `STRIPE_SECRET_KEY=${redact}`,
    'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_example',
    'REDIS_URL=redis://localhost:6379',
    'UNRELATED_FLAG=true',
    'not a key line',
  ].join('\n'))
  assert.deepEqual(detected.nodes, [
    { kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL' },
    { kind: 'service', name: 'Stripe', serviceType: 'API' },
    { kind: 'service', name: 'Clerk', serviceType: 'API' },
    { kind: 'service', name: 'Redis', serviceType: 'Cache' },
  ])
  assert.ok(!JSON.stringify(detected).includes(redact))
  assert.throws(() => parseEnvExample('FOO=bar\n'), { code: 'empty' })
})

test('readInfrastructureFile routes package.json and .env.example by name', async () => {
  const pkg = new File(['{"name":"api","dependencies":{"express":"4.0.0","pg":"8.0.0"}}'], 'package.json')
  const fromPkg = await readInfrastructureFile(pkg)
  assert.equal(fromPkg.stack, 'Express')
  assert.equal(fromPkg.projectName, 'api')
  const env = new File(['OPENAI_API_KEY=\n'], '.env.example')
  assert.deepEqual((await readInfrastructureFile(env)).nodes, [{ kind: 'service', name: 'OpenAI', serviceType: 'API' }])
  await assert.rejects(readInfrastructureFile(new File(['{}'], 'other.json')), { code: 'format' })
})

test('pasted env text uses only key names, even with comments, export and CRLF', async () => {
  const text = ['# local', '', ' export POSTGRES_URL=' + redact, 'REDIS_URL=' + redact,
    'REDIS_USER=' + redact, 'S3_BUCKET=' + redact, 'VERCEL=1', 'STRIPE_KEY=' + redact].join('\r\n')
  const preview = await parsePastedInfrastructure(text)
  assert.deepEqual(preview.nodes.map((node) => node.name), ['PostgreSQL', 'Redis', 'S3', 'Vercel', 'Stripe'])
  assert.ok(!JSON.stringify(preview).includes(redact))
})

test('paste reuses package and Compose previews without importing configuration values', async () => {
  const pkg = '  ' + JSON.stringify({ name: 'shop', dependencies: { pg: 'latest' } })
  assert.deepEqual(await parsePastedInfrastructure(pkg), parsePackageJson(pkg))
  const compose = '# demo\nservices:\n  cache:\n    image: redis\n    environment:\n      - REDIS_URL=' + redact
  assert.deepEqual(await parsePastedInfrastructure(compose), { stack: 'Docker Compose', nodes: await parseCompose(compose) })
})

test('paste rejects invalid, empty and oversized input', async () => {
  await assert.rejects(parsePastedInfrastructure('{bad'), { code: 'syntax' })
  await assert.rejects(parsePastedInfrastructure('  \n# nothing'), { code: 'empty' })
  await assert.rejects(parsePastedInfrastructure('REDIS_URL=' + 'é'.repeat(infrastructureFileLimit / 2)), { code: 'file-size' })
})

test('Compose ports are listed per service without host addresses or variables', async () => {
  const values = await parseCompose(`
services:
  web:
    build: .
    ports: ["8080:80", "127.0.0.1:8443:443", "[::1]:9000:9000", 3000, "3000", "6060:6060/udp", "5000-5002:5000-5002"]
  db:
    image: postgres:16@sha256:abc
    ports:
      - { target: 5432, published: "15432", host_ip: 10.1.2.3, protocol: tcp }
      - target: 53
        protocol: udp
  variables:
    ports: ["\${PORT:-4000}:4000", "8000:\${INNER:-80}", "\${ALL}", "\${SHOULD_NOT_APPEAR}:81"]
  none: { ports: [], expose: ["9000"] }
  invalid: { ports: 80 }
`)
  assert.deepEqual(values, [
    { kind: 'service', serviceType: 'API', name: 'web', ports: ['8080:80', '8443:443', '9000:9000', '3000', '6060:6060/udp', '5000-5002:5000-5002'] },
    { kind: 'database', engine: 'PostgreSQL', name: 'db', ports: ['15432:5432', '53/udp'] },
    { kind: 'service', serviceType: 'API', name: 'variables', ports: ['4000', '81'] },
    { kind: 'service', serviceType: 'API', name: 'none' },
    { kind: 'service', serviceType: 'API', name: 'invalid' },
  ])
  const resources = makeInfrastructureResources(values, 'Sample', 'Docker Compose', 'Local')
  assert.deepEqual(resources.slice(2, 5).map(({ notes }) => notes), ['Ports: 15432:5432, 53/udp', 'Ports: 4000, 81', ''])
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
  assert.doesNotMatch(JSON.stringify(resources), /SHOULD_NOT_APPEAR|10\.1\.2\.3|127\.0\.0\.1/)
})

test('Dockerfile detection reads base images and exposed ports only', () => {
  const detected = parseDockerfile([
    '# syntax=docker/dockerfile:1',
    'ARG NODE_VERSION=22',
    'FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS build',
    `ENV TOKEN=${redact}`,
    'EXPOSE 9229',
    'RUN npm ci && \\',
    '  # FROM python',
    '  npm run build',
    'RUN <<EOF',
    'FROM ruby:3',
    'EXPOSE 1',
    'EOF',
    '',
    'from docker.io/library/nginx:1.27 as base',
    'expose 80/tcp 443',
    'FROM base',
    'EXPOSE 53/udp $PORT \\',
    '  8080',
  ].join('\n'))
  assert.deepEqual(detected, {
    stack: 'Node.js + Nginx',
    nodes: [{ kind: 'service', name: 'Docker container', serviceType: 'API', ports: ['80', '443', '53/udp', '8080'] }],
  })
  assert.deepEqual(parseDockerfile('FROM postgres:16\nEXPOSE 5432').nodes, [
    { kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL', ports: ['5432'] },
  ])
  // With another escape character, a trailing backslash does not continue the line.
  assert.deepEqual(parseDockerfile('# escape=`\r\nFROM registry.example:5000/node:1\r\nRUN dir C:\\\r\nEXPOSE `\r\n  80\r\n'), {
    stack: 'Docker', nodes: [{ kind: 'service', name: 'Docker container', serviceType: 'API', ports: ['80'] }],
  })
  assert.deepEqual(parseDockerfile('FROM nginx\nEXPOSE 0 65536 123/surprise 100-99 8080').nodes[0].ports, ['8080'])
  assert.throws(() => parseDockerfile('RUN true'), { code: 'format' })
  assert.throws(() => parseDockerfile('FROM'), { code: 'syntax' })
  assert.throws(() => parseDockerfile('#'.repeat(infrastructureFileLimit + 1)), { code: 'file-size' })
})

test('Dockerfiles are recognized by file name and when pasted', async () => {
  const text = '# app\nFROM golang:1.24\nEXPOSE 8080\n'
  for (const name of ['Dockerfile', 'Dockerfile.dev', 'Dockerfile.yaml', 'api.Dockerfile', 'Containerfile']) {
    assert.equal((await readInfrastructureFile(new File([text], name))).stack, 'Go', name)
  }
  await assert.rejects(() => readInfrastructureFile(new File([text], 'dockerfile-notes')), { code: 'format' })
  assert.equal((await parsePastedInfrastructure(text)).stack, 'Go')
  assert.equal((await parsePastedInfrastructure('ARG V=1\nFROM python:$V')).stack, 'Python')
  assert.equal((await parsePastedInfrastructure('services: { web: { image: node } }')).stack, 'Docker Compose')
})

test('Prisma schema detection extracts engine and model names without reading credentials', async () => {
  const prisma = `
// model CommentedOut { id Int }
datasource db {
  provider = "postgresql"
  url      = "postgres://user:${redact}@localhost:5432/app"
}
model User {
  id Int @id
}
model Post {
  id Int @id
}
`
  const detected = parsePrismaSchema(prisma)
  assert.deepEqual(detected, {
    stack: 'Prisma',
    nodes: [{ kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL', tables: ['User', 'Post'] }],
  })
  assert.equal(parsePrismaSchema('datasource db {\n provider = "mysql"\n}').nodes[0].engine, 'MySQL')
  assert.equal(parsePrismaSchema('datasource db {\n provider = "sqlite"\n}').nodes[0].engine, 'SQLite')
  assert.equal(parsePrismaSchema('datasource db {\n provider = "mongodb"\n}').nodes[0].engine, 'MongoDB')

  const resources = makeInfrastructureResources(detected.nodes, 'Prisma App', detected.stack, 'Local')
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
  assert.ok(!JSON.stringify(resources).includes(redact))
  assert.equal(resources[1].notes, 'Tables: User, Post')

  assert.equal((await readInfrastructureFile(new File([prisma], 'schema.prisma'))).stack, 'Prisma')
  assert.equal((await parsePastedInfrastructure(prisma)).stack, 'Prisma')
  assert.throws(() => parsePrismaSchema('not a prisma schema'), { code: 'format' })
  assert.throws(() => parsePrismaSchema('datasource db {}'), { code: 'empty' })
})

test('Drizzle schema detection extracts dialect and table names', async () => {
  const pgSchema = `
import { pgTable, serial, text } from 'drizzle-orm/pg-core'
// pgTable('ignored_comment', {})
export const users = pgTable('users', { id: serial('id') })
export const orders = pgTable("orders", { id: serial('id') })
`
  assert.deepEqual(parseDrizzleSchema(pgSchema), {
    stack: 'Drizzle ORM',
    nodes: [{ kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL', tables: ['users', 'orders'] }],
  })
  assert.deepEqual(parseDrizzleSchema(`import { mysqlTable } from 'drizzle-orm/mysql-core'\nexport const items = mysqlTable('items', {})`), {
    stack: 'Drizzle ORM',
    nodes: [{ kind: 'database', name: 'MySQL', engine: 'MySQL', tables: ['items'] }],
  })
  assert.deepEqual(parseDrizzleSchema(`import { sqliteTable } from 'drizzle-orm/sqlite-core'\nexport const logs = sqliteTable('logs', {})`), {
    stack: 'Drizzle ORM',
    nodes: [{ kind: 'database', name: 'SQLite', engine: 'SQLite', tables: ['logs'] }],
  })

  assert.equal((await readInfrastructureFile(new File([pgSchema], 'schema.ts'))).stack, 'Drizzle ORM')
  assert.equal((await parsePastedInfrastructure(pgSchema)).stack, 'Drizzle ORM')
  assert.throws(() => parseDrizzleSchema('export const x = 42'), { code: 'format' })
})

test('SQLAlchemy models detection extracts engine and table/model names', async () => {
  const pyModels = `
from sqlalchemy import Column, Integer, create_engine
from sqlalchemy.orm import DeclarativeBase
# class Ignored(Base): pass
engine = create_engine("postgresql+psycopg://user:${redact}@localhost/db")

class Base(DeclarativeBase):
    pass

class User(Base):
    __tablename__ = 'users'
    id = Column(Integer, primary_key=True)

class AuditLog(Base):
    id = Column(Integer, primary_key=True)
`
  const detected = parseSqlAlchemyModels(pyModels)
  assert.deepEqual(detected, {
    stack: 'SQLAlchemy',
    nodes: [{ kind: 'database', name: 'PostgreSQL', engine: 'PostgreSQL', tables: ['users', 'AuditLog'] }],
  })
  assert.ok(!JSON.stringify(makeInfrastructureResources(detected.nodes, 'Py App', detected.stack, 'Local')).includes(redact))

  assert.equal(parseSqlAlchemyModels('from sqlalchemy import create_engine\nengine = create_engine("sqlite:///app.db")').nodes[0].engine, 'SQLite')
  assert.equal((await readInfrastructureFile(new File([pyModels], 'models.py'))).stack, 'SQLAlchemy')
  assert.equal((await parsePastedInfrastructure(pyModels)).stack, 'SQLAlchemy')
  assert.throws(() => parseSqlAlchemyModels('print("hello")'), { code: 'format' })
})

test('ORM hints in values and comments do not reroute established paste formats', async () => {
  const compose = 'services:\n  db:\n    image: postgres\n    environment:\n      DOC: "from sqlalchemy import Column"'
  assert.deepEqual(await parsePastedInfrastructure(compose), { stack: 'Docker Compose', nodes: await parseCompose(compose) })
  const env = 'DATABASE_URL=postgres://localhost/app\n# from sqlalchemy import Column'
  assert.deepEqual(await parsePastedInfrastructure(env), parseEnvExample(env))
  const docker = 'FROM node:22\n# from sqlalchemy import Column'
  assert.deepEqual(await parsePastedInfrastructure(docker), parseDockerfile(docker))
})

test('long ORM previews produce resources that pass the export schema', () => {
  const schema = Array.from({ length: 100 }, (_, i) => `model Model${i}_${'x'.repeat(100)} { id Int }`).join('\n')
  const detected = parsePrismaSchema(schema)
  const resources = makeInfrastructureResources(detected.nodes, 'Large schema', detected.stack, 'Local')
  assert.ok(exportSchema.safeParse({ format: 'stackatlas', version: 1, exportedAt: new Date().toISOString(), resources }).success)
})

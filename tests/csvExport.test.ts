import test from 'node:test'
import assert from 'node:assert/strict'
import { escapeCsvCell, renewalsCsv } from '../src/files'
import type { Database, Domain, Project, Resource, Subscription } from '../src/model'

test('escapeCsvCell handles empty values, commas, quotes, newlines, and formula prefixes', () => {
  assert.equal(escapeCsvCell(''), '')
  assert.equal(escapeCsvCell(null), '')
  assert.equal(escapeCsvCell(undefined), '')
  assert.equal(escapeCsvCell('plain'), 'plain')
  assert.equal(escapeCsvCell(0), '0')
  assert.equal(escapeCsvCell(12.5), '12.5')
  assert.equal(escapeCsvCell(-12.5), '-12.5')
  assert.equal(escapeCsvCell('  =1+1'), "'  =1+1")
  assert.equal(escapeCsvCell('  ordinary text'), '  ordinary text')
  assert.equal(escapeCsvCell('Cloud, Pro'), '"Cloud, Pro"')
  assert.equal(escapeCsvCell('Say "Hi"'), '"Say ""Hi"""')
  assert.equal(escapeCsvCell('Line 1\nLine 2'), '"Line 1\nLine 2"')
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)")
  assert.equal(escapeCsvCell('+1+2'), "'+1+2")
  assert.equal(escapeCsvCell('-cmd'), "'-cmd")
  assert.equal(escapeCsvCell('@SUM(A1)'), "'@SUM(A1)")
  assert.equal(escapeCsvCell('\tcmd'), "'\tcmd")
  assert.equal(escapeCsvCell('+cmd,"quoted"'), '"\'+cmd,""quoted"""')
})

test('renewalsCsv outputs RFC 4180 rows with categories, projects, escaping, and empty fields', () => {
  const domain: Domain = {
    kind: 'domain',
    id: 'dom-1',
    name: 'example.org',
    notes: '',
    registrar: 'Name, "Cheap"',
    expiresOn: '2027-03-01',
    autoRenew: true,
    annualCost: 15,
    projectId: 'proj-1',
  }
  const dbPlan: Subscription = {
    kind: 'subscription',
    id: 'sub-db',
    name: '=Postgres, Pro',
    notes: '',
    provider: 'Neon',
    cycle: 'Monthly',
    amount: 19,
    billsOn: '2027-01-15',
  }
  const hostingPlan: Subscription = {
    kind: 'subscription',
    id: 'sub-host',
    name: 'Edge Hosting',
    notes: '',
    provider: 'Vercel',
    cycle: 'Annual',
    amount: 240,
    billsOn: '2027-02-01',
  }
  const unlinkedPlan: Subscription = {
    kind: 'subscription',
    id: 'sub-other',
    name: 'Monitoring',
    notes: '',
    provider: 'Better Stack',
    cycle: 'Monthly',
    amount: 0,
    billsOn: '2027-04-01',
  }
  const db: Database = {
    kind: 'database',
    id: 'db-1',
    name: 'Primary DB',
    notes: '',
    engine: 'PostgreSQL',
    environment: 'Prod',
    status: 'Healthy',
    subscriptionIds: ['sub-db'],
  }
  const projectA: Project = {
    kind: 'project',
    id: 'proj-1',
    name: 'Alpha, Core',
    notes: '',
    status: 'Synced',
    stack: 'ts',
    repository: '',
    nextSteps: '',
    databaseIds: ['db-1'],
    subscriptionIds: ['sub-host'],
  }
  const projectB: Project = {
    kind: 'project',
    id: 'proj-2',
    name: 'Beta',
    notes: '',
    status: 'In progress',
    stack: 'ts',
    repository: '',
    nextSteps: '',
    databaseIds: [],
    subscriptionIds: ['sub-host'],
  }

  const resources: Resource[] = [domain, dbPlan, hostingPlan, unlinkedPlan, db, projectA, projectB]
  const csv = renewalsCsv(resources, 'EUR')
  const lines = csv.split('\r\n')

  assert.deepEqual(lines, [
    'name,category,provider,billing_cycle,amount,currency,next_renewal,project',
    '"\'=Postgres, Pro",Database,Neon,Monthly,19,EUR,2027-01-15,"Alpha, Core"',
    'Edge Hosting,Hosting,Vercel,Annual,240,EUR,2027-02-01,"Alpha, Core, Beta"',
    'example.org,Domain,"Name, ""Cheap""",Annual,15,EUR,2027-03-01,"Alpha, Core"',
    'Monitoring,Subscription,Better Stack,Monthly,0,EUR,2027-04-01,',
  ])
})

test('renewalsCsv returns only the header row when there are no renewals', () => {
  assert.equal(
    renewalsCsv([], 'USD'),
    'name,category,provider,billing_cycle,amount,currency,next_renewal,project',
  )
})

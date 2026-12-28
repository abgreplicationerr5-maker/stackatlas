import test from 'node:test'
import assert from 'node:assert/strict'
import { csvField, renewalsCsv } from '../src/csv'
import type { Domain, Project, Subscription } from '../src/model'

const project: Project = {
  kind: 'project', id: 'site', name: 'Site rebuild', notes: '', status: 'In progress',
  stack: 'Vite', repository: '', nextSteps: '', databaseIds: [], subscriptionIds: [],
}
const domain: Domain = {
  kind: 'domain', id: 'web', name: 'example.org', notes: '', registrar: 'Example, Inc.',
  expiresOn: '2027-01-01', autoRenew: false, annualCost: 15, projectId: project.id,
}
const plan: Subscription = {
  kind: 'subscription', id: 'plan', name: 'Pro "Team"', notes: '', provider: 'Example',
  billsOn: '2027-02-01', cycle: 'Monthly', amount: 9.75,
}

test('csvField quotes delimiters, quotes and line breaks only when needed', () => {
  assert.equal(csvField('plain'), 'plain')
  assert.equal(csvField(''), '')
  assert.equal(csvField(9.75), '9.75')
  assert.equal(csvField(' =1+1'), "' =1+1")
  assert.equal(csvField('-pending'), "'-pending")
  assert.equal(csvField(-1), '-1')
  assert.equal(csvField('a,b'), '"a,b"')
  assert.equal(csvField('say "hi"'), '"say ""hi"""')
  assert.equal(csvField('two\r\nlines'), '"two\r\nlines"')
})

test('renewalsCsv writes RFC 4180 rows with project names and empty cells', () => {
  const csv = renewalsCsv([domain, plan], [project], 'BRL')
  assert.equal(
    csv,
    'name,category,provider,billing_cycle,amount,currency,next_renewal,project\r\n' +
      'example.org,domain,"Example, Inc.",Annual,15,BRL,2027-01-01,Site rebuild\r\n' +
      '"Pro ""Team""",subscription,Example,Monthly,9.75,BRL,2027-02-01,\r\n',
  )
})

test('renewalsCsv keeps an unknown project reference empty and leaves no row behind', () => {
  const csv = renewalsCsv([{ ...domain, projectId: 'missing' }], [], 'USD')
  assert.equal(csv.split('\r\n')[1], 'example.org,domain,"Example, Inc.",Annual,15,USD,2027-01-01,')
})

test('subscription rows include projects that reference a plan', () => {
  const linked = { ...project, subscriptionIds: [plan.id] }
  assert.match(renewalsCsv([plan], [linked, plan], 'BRL'), /,Site rebuild\r\n$/)
})

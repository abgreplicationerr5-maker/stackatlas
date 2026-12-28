import { renewalDate, type Renewal, type Resource } from './model'

const header = ['name', 'category', 'provider', 'billing_cycle', 'amount', 'currency', 'next_renewal', 'project']

// RFC 4180: quote a field when it contains a delimiter, a quote or a line break,
// and double each embedded quote.
export function csvField(value: string | number) {
  // Spreadsheet applications interpret formula-like text even in quoted CSV cells.
  const text = typeof value === 'string' && /^(?:[\t\r\n]|\s*[=+@-])/.test(value)
    ? "'" + value
    : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function renewalsCsv(renewals: Renewal[], resources: Resource[], currency: string) {
  const projects = resources.filter((resource) => resource.kind === 'project')
  const projectNames = new Map(projects.map(project => [project.id, project.name]))
  const databases = new Map(resources.filter(resource => resource.kind === 'database').map(db => [db.id, db]))
  const planProjects = new Map<string, string[]>()
  for (const project of projects) {
    const plans = new Set(project.subscriptionIds)
    for (const id of project.databaseIds) {
      for (const plan of databases.get(id)?.subscriptionIds ?? []) plans.add(plan)
    }
    for (const plan of plans) {
      const names = planProjects.get(plan) ?? []
      names.push(project.name)
      planProjects.set(plan, names)
    }
  }
  const rows = renewals.map((item) => {
    const domain = item.kind === 'domain'
    return [
      item.name,
      item.kind,
      domain ? item.registrar : item.provider,
      domain ? 'Annual' : item.cycle,
      domain ? item.annualCost : item.amount,
      currency,
      renewalDate(item),
      domain ? projectNames.get(item.projectId ?? '') ?? '' : (planProjects.get(item.id) ?? []).join('; '),
    ].map(csvField).join(',')
  })
  return [header.join(','), ...rows].join('\r\n') + '\r\n'
}

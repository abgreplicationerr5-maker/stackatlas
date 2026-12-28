import { renewalDate, type Renewal, type Resource } from './model'

const header = ['name', 'category', 'provider', 'billing_cycle', 'amount', 'currency', 'next_renewal', 'project']

// RFC 4180: quote a field when it contains a delimiter, a quote or a line break,
// and double each embedded quote.
export function csvField(value: string | number) {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function renewalsCsv(renewals: Renewal[], resources: Resource[], currency: string) {
  const projectNames = new Map(resources.filter((resource) => resource.kind === 'project').map((project) => [project.id, project.name]))
  const rows = renewals.map((item) => {
    const domain = item.kind === 'domain'
    const projectId = 'projectId' in item ? item.projectId : null
    return [
      item.name,
      item.kind,
      domain ? item.registrar : item.provider,
      domain ? 'Annual' : item.cycle,
      domain ? item.annualCost : item.amount,
      currency,
      renewalDate(item),
      projectId ? projectNames.get(projectId) ?? '' : '',
    ].map(csvField).join(',')
  })
  return [header.join(','), ...rows].join('\r\n') + '\r\n'
}

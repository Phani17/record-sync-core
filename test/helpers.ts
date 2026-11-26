import { Change, CrmName, OpType } from '../src/changes/change'
import { Contact, Lifecycle } from '../src/crm/contact'

export const contact = (id: string, extra: Partial<Contact> = {}): Contact => {
  return {
    id,
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: `${id}@example.com`,
    phone: '(415) 555-0100',
    company: 'Analytical Engines',
    lifecycle: Lifecycle.Customer,
    updatedAt: '2026-11-19T10:00:00.000Z',
    ...extra,
  }
}

export const change = (
  recordId: string,
  version: number,
  op: OpType = OpType.Update,
  opts: { tenant?: string; crm?: CrmName; contact?: Partial<Contact>; at?: number } = {},
): Change => {
  return {
    tenant: opts.tenant ?? 't1',
    crm: opts.crm ?? CrmName.Salesforce,
    recordId,
    op,
    version,
    contact: op === OpType.Delete ? undefined : contact(recordId, opts.contact),
    receivedAt: opts.at ?? 0,
  }
}

import { CrmName } from '../changes/change'
import { Contact } from './contact'

export const CRM_CLIENTS = Symbol('CRM_CLIENTS')

// One per provider. `prepare` is pure (map + validate, no network) so the dispatcher can
// check for no-op changes before spending a rate limit token.
export interface CrmClient<P = unknown> {
  readonly name: CrmName
  prepare(contact: Contact): P
  // create-or-update keyed on our id, so a retried create can't make a duplicate
  upsert(tenant: string, ourId: string, payload: P): Promise<string>
  update(tenant: string, crmId: string, payload: P): Promise<void>
  remove(tenant: string, crmId: string): Promise<void>
  findId(tenant: string, ourId: string): Promise<string | undefined>
}

export type CrmClients = Record<CrmName, CrmClient>

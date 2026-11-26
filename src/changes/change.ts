import { Contact, contactSchema } from '../crm/contact'

// Values are declared once as const objects (not TS enums: plain strings at runtime, no extra
// emitted code, and they drop straight into the JSON Schemas below). The type of the same name
// is the union of the values.

// A provider is a CrmClient (crm/<name>/) plus an entry here; the dispatcher never changes.
// Each (tenant, crm) pair gets its own lane, so one CRM being slow or down never holds up
// the other.
export const CrmName = {
  Salesforce: 'salesforce',
  Hubspot: 'hubspot',
} as const
export type CrmName = (typeof CrmName)[keyof typeof CrmName]

export const OpType = {
  Create: 'create',
  Update: 'update',
  Delete: 'delete',
} as const
export type OpType = (typeof OpType)[keyof typeof OpType]

// One change to one record, as it would come from CDC stream / outbox.
export interface Change {
  tenant: string
  crm: CrmName
  recordId: string
  op: OpType
  // Full snapshot, not a diff. We sync state, not operations, which is what lets us coalesce.
  contact?: Contact
  // Monotonic per record (think WAL position / row version). Used to drop replays and
  // out-of-order deliveries. At-least-once delivery means we will see both.
  version: number
  receivedAt: number
}

export const changeSchema = {
  type: 'object',
  required: ['tenant', 'crm', 'recordId', 'op', 'version'],
  additionalProperties: false,
  properties: {
    tenant: { type: 'string', minLength: 1, maxLength: 64 },
    crm: { enum: Object.values(CrmName) },
    recordId: { type: 'string', minLength: 1, maxLength: 64 },
    op: { enum: Object.values(OpType) },
    version: { type: 'integer', minimum: 0 },
    contact: contactSchema,
  },
  // create/update must carry the snapshot, delete doesn't need one
  if: { properties: { op: { enum: [OpType.Create, OpType.Update] } } },
  then: { required: ['contact'] },
} as const

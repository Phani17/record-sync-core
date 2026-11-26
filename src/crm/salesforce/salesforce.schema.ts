export const SalesforceStage = {
  Lead: 'Lead',
  CustomerActive: 'Customer - Active',
  CustomerChurned: 'Customer - Churned',
} as const
export type SalesforceStage = (typeof SalesforceStage)[keyof typeof SalesforceStage]

export interface SalesforceContact {
  FirstName?: string
  LastName: string
  Email: string
  Phone?: string
  Account?: { Name: string }
  Lifecycle_Stage__c: SalesforceStage
  // external id field on the Contact object, used for upsert
  Ops_Id__c: string
}

export const salesforceContactSchema = {
  type: 'object',
  required: ['LastName', 'Email', 'Lifecycle_Stage__c', 'Ops_Id__c'],
  additionalProperties: false,
  properties: {
    FirstName: { type: 'string', maxLength: 40 },
    LastName: { type: 'string', minLength: 1, maxLength: 80 },
    Email: { type: 'string', format: 'email', maxLength: 80 },
    Phone: { type: 'string', pattern: '^\\+[1-9][0-9]{7,14}$' },
    Account: {
      type: 'object',
      required: ['Name'],
      additionalProperties: false,
      properties: { Name: { type: 'string', minLength: 1, maxLength: 255 } },
    },
    Lifecycle_Stage__c: { enum: Object.values(SalesforceStage) },
    Ops_Id__c: { type: 'string', minLength: 1, maxLength: 64 },
  },
} as const

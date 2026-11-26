// HubSpot's built-in lifecycle stages (internal values). We only write three of them; the
// rest can appear on records someone edited in HubSpot, so the schema accepts them all.
export const HubspotStage = {
  Subscriber: 'subscriber',
  Lead: 'lead',
  MarketingQualifiedLead: 'marketingqualifiedlead',
  SalesQualifiedLead: 'salesqualifiedlead',
  Opportunity: 'opportunity',
  Customer: 'customer',
  Evangelist: 'evangelist',
  Other: 'other',
} as const
export type HubspotStage = (typeof HubspotStage)[keyof typeof HubspotStage]

// HubSpot wants every property as a string under `properties`.
export interface HubspotContact {
  properties: {
    email: string
    firstname?: string
    lastname?: string
    phone?: string
    company?: string
    lifecyclestage: HubspotStage
    // custom unique property, created when the tenant connects. Upserts are keyed on it.
    ops_id: string
  }
}

export const hubspotContactSchema = {
  type: 'object',
  required: ['properties'],
  additionalProperties: false,
  properties: {
    properties: {
      type: 'object',
      required: ['email', 'lifecyclestage', 'ops_id'],
      additionalProperties: false,
      properties: {
        email: { type: 'string', format: 'email', maxLength: 254 },
        firstname: { type: 'string', maxLength: 255 },
        lastname: { type: 'string', maxLength: 255 },
        phone: { type: 'string', pattern: '^\\+[1-9][0-9]{7,14}$' },
        company: { type: 'string', minLength: 1, maxLength: 255 },
        lifecyclestage: { enum: Object.values(HubspotStage) },
        ops_id: { type: 'string', minLength: 1, maxLength: 64 },
      },
    },
  },
} as const

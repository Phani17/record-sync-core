// Our internal contact. Every provider maps to and from this shape.

export const Lifecycle = {
  Lead: 'lead',
  Customer: 'customer',
  Churned: 'churned',
} as const
export type Lifecycle = (typeof Lifecycle)[keyof typeof Lifecycle]

export interface Contact {
  id: string
  firstName?: string
  lastName?: string
  email: string
  phone?: string
  company?: string
  lifecycle: Lifecycle
  updatedAt: string
}

export const contactSchema = {
  type: 'object',
  required: ['id', 'email', 'lifecycle', 'updatedAt'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 64 },
    firstName: { type: 'string', maxLength: 80 },
    lastName: { type: 'string', maxLength: 80 },
    email: { type: 'string', format: 'email' },
    phone: { type: 'string', maxLength: 40 },
    company: { type: 'string', maxLength: 255 },
    lifecycle: { enum: Object.values(Lifecycle) },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const

// Temporary for this. A real version would use libphonenumber and the
// tenant's default country.
export const toE164 = (raw?: string): string | undefined => {
  if (!raw) return undefined
  const plus = raw.trim().startsWith('+')
  const digits = raw.replace(/\D/g, '')
  if (plus && digits.length >= 8 && digits.length <= 15) return `+${digits}`
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`
  return undefined
}

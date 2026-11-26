// Exponential with jitter so a CRM blip doesn't make every worker retry in lockstep.
export const backoff = (attempt: number, baseMs: number, capMs: number, random = Math.random) => {
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt)
  return Math.round(ceiling * (0.5 + random() * 0.5))
}

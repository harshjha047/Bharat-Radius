/** Plan validity entered as a number and a unit; the API stores whole days (plans.validityDays). */
export type ValidityUnit = 'days' | 'weeks' | 'months' | 'years';

/** Shown in this order in the unit select. 1 month = 30 days, 1 year = 365 days (as billing counts them). */
export const VALIDITY_UNITS: readonly { unit: ValidityUnit; label: string; days: number }[] = [
  { unit: 'days', label: 'Days', days: 1 },
  { unit: 'weeks', label: 'Weeks', days: 7 },
  { unit: 'months', label: 'Months', days: 30 },
  { unit: 'years', label: 'Years', days: 365 },
];

/**
 * The API's limits for validityDays (apps/api/src/network/plans.ts). The web app cannot import the API's schema;
 * validity.test.ts fails if these differ from the minimum/maximum in the generated openapi.json.
 */
export const VALIDITY_DAYS = { min: 1, max: 3660 } as const;

const DAYS: Record<ValidityUnit, number> = { days: 1, weeks: 7, months: 30, years: 365 };

export const toDays = (value: number, unit: ValidityUnit): number => value * DAYS[unit];

/** The largest unit that divides `days` exactly (years, months, weeks, then days): 365 = 1 year, 45 = 45 days. */
export function fromDays(days: number): { value: number; unit: ValidityUnit } {
  for (const unit of ['years', 'months', 'weeks'] as const)
    if (days > 0 && days % DAYS[unit] === 0) return { value: days / DAYS[unit], unit };
  return { value: days, unit: 'days' };
}

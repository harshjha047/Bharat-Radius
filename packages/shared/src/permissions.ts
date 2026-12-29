export const PERMISSIONS = [
  'subscribers.read',
  'subscribers.write',
  'subscribers.delete',
  'subscribers.kick',
  'subscribers.cancel_plan',
  'subscribers.password.reveal',
  'subscribers.export',
  'kyc.view',
  'kyc.upload',
  'kyc.verify',
  'branding.manage',
  'sessions.read',
  'compliance.lookup',
  'compliance.export',
  'nas.read',
  'nas.write',
  'plans.read',
  'plans.write',
  'resellers.read',
  'resellers.write',
  /** Open, extend and end a reseller's password learning window; reset learned passwords. ISP staff only. */
  'password_learning.manage',
  'billing.read',
  'recharges.create',
  'recharges.override',
  'wallets.transfer',
  'wallets.refund',
  'wallets.adjust',
  'billing.cash',
  'reports.view',
  'tickets.read',
  'tickets.write',
  'tickets.assign',
  'imports.run',
  'users.read',
  'users.write',
  'roles.write',
  'audit.view',
  'tenant.settings',
] as const;

/**
 * Permissions only ISP app keys hold (never on a panel role; isPermission and role editing use PERMISSIONS): the
 * customer app reads one customer's billing without the staff-wide billing.read.
 */
export const INTEGRATION_ONLY_PERMISSIONS = [
  'invoices.read',
  'payments.read',
  'recharges.read',
  'payments.link',
] as const;

export type Permission = (typeof PERMISSIONS)[number] | (typeof INTEGRATION_ONLY_PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);
export const isPermission = (p: string): p is Permission => PERMISSION_SET.has(p);

export type RoleScope = 'tenant' | 'reseller';

export interface BuiltInRole {
  name: string;
  scope: RoleScope;
  requireMfa: boolean;
  permissions: readonly Permission[];
}

/**
 * Sensitive permissions only ISP staff hold, or give to a level-1 reseller (directly under the ISP). Never inherited:
 * a level-1 reseller has one only when it is ticked for it, and no reseller below level 1 can have them.
 */
export const L1_ONLY_PERMISSIONS: readonly Permission[] = [
  'subscribers.delete',
  'subscribers.export',
  'tickets.assign',
  'plans.write',
];
const L1_ONLY: ReadonlySet<string> = new Set(L1_ONLY_PERMISSIONS);
export const isL1OnlyPermission = (p: string): boolean => L1_ONLY.has(p);
/** Any level may have these, but only by a tick at every level down to it. */
export const TICK_EVERY_LEVEL_PERMISSIONS: readonly Permission[] = [
  'wallets.refund',
  'subscribers.cancel_plan',
];
/** Never inherited: a reseller has one only when it is ticked for that reseller itself. */
const OWN_TICK: ReadonlySet<string> = new Set([...L1_ONLY_PERMISSIONS, ...TICK_EVERY_LEVEL_PERMISSIONS]);

/** Permissions a reseller-scoped role may ever hold; the API refuses anything else on reseller roles. */
export const RESELLER_PERMISSIONS: readonly Permission[] = [
  'subscribers.read',
  'subscribers.write',
  'subscribers.kick',
  'subscribers.password.reveal',
  'kyc.upload',
  'branding.manage',
  'sessions.read',
  'nas.read',
  'nas.write',
  'plans.read',
  'resellers.read',
  'resellers.write',
  'billing.read',
  'recharges.create',
  'recharges.override',
  'wallets.transfer',
  'billing.cash',
  'reports.view',
  'tickets.read',
  'tickets.write',
  'users.read',
  'users.write',
  ...TICK_EVERY_LEVEL_PERMISSIONS,
  ...L1_ONLY_PERMISSIONS,
];

export const BUILT_IN_ROLES: readonly BuiltInRole[] = [
  { name: 'ISP Admin', scope: 'tenant', requireMfa: true, permissions: PERMISSIONS },
  {
    name: 'Support',
    scope: 'tenant',
    requireMfa: false,
    permissions: [
      'subscribers.read',
      'subscribers.write',
      'subscribers.kick',
      'kyc.view',
      'kyc.upload',
      'sessions.read',
      'nas.read',
      'plans.read',
      'resellers.read',
      'billing.read',
      'tickets.read',
      'tickets.write',
      'tickets.assign',
    ],
  },
  {
    name: 'Technician',
    scope: 'tenant',
    requireMfa: false,
    permissions: ['subscribers.read', 'subscribers.kick', 'sessions.read', 'tickets.read', 'tickets.write'],
  },
  {
    name: 'Accountant',
    scope: 'tenant',
    requireMfa: false,
    permissions: [
      'subscribers.read',
      'plans.read',
      'resellers.read',
      'billing.read',
      'recharges.create',
      'wallets.transfer',
      'wallets.refund',
      'billing.cash',
      'reports.view',
      'tickets.read',
      'audit.view',
    ],
  },
  { name: 'Reseller Owner', scope: 'reseller', requireMfa: false, permissions: RESELLER_PERMISSIONS },
  {
    name: 'Reseller Staff',
    scope: 'reseller',
    requireMfa: false,
    permissions: [
      'subscribers.read',
      'subscribers.write',
      'kyc.upload',
      'sessions.read',
      'nas.read',
      'plans.read',
      'billing.read',
      'recharges.create',
      'billing.cash',
      'tickets.read',
      'tickets.write',
    ],
  },
];

/**
 * What a reseller may actually use. `chain` is every reseller from the top (level 1) down to it, so its length is the
 * reseller's level. Each level can only narrow what is above it; an absent list means "everything the level above
 * has". Level-1-only permissions count only when ticked on a level-1 reseller, and never below level 1; refunds and
 * cancelling a plan only when ticked at every level down to it.
 */
export function effectiveResellerPermissions(
  chain: readonly { permissions?: readonly string[] | undefined }[],
): Permission[] {
  let keep: ReadonlySet<string> = new Set(RESELLER_PERMISSIONS);
  chain.forEach((r, i) => {
    const given = r.permissions ? new Set(r.permissions) : null;
    keep = new Set(
      [...keep].filter((p) => (i === 0 || !L1_ONLY.has(p)) && (given ? given.has(p) : !OWN_TICK.has(p))),
    );
  });
  return RESELLER_PERMISSIONS.filter((p) => keep.has(p));
}

/** What a parent may give a new or existing child. `parentChain` = the child's ancestors, top first ([] = ISP). */
export function grantableToChild(
  parentChain: readonly { permissions?: readonly string[] | undefined }[],
): Permission[] {
  if (!parentChain.length) return [...RESELLER_PERMISSIONS];
  return effectiveResellerPermissions(parentChain).filter((p) => !L1_ONLY.has(p));
}

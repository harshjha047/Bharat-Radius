export const PERMISSIONS = [
  'subscribers.read',
  'subscribers.write',
  'subscribers.delete',
  'subscribers.kick',
  'subscribers.password.reveal',
  'subscribers.export',
  'kyc.view',
  'kyc.upload',
  'kyc.verify',
  'branding.manage',
  'sessions.read',
  'compliance.lookup',
  'nas.read',
  'nas.write',
  'plans.read',
  'plans.write',
  'resellers.read',
  'resellers.write',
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

export type Permission = (typeof PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);
export const isPermission = (p: string): p is Permission => PERMISSION_SET.has(p);

export type RoleScope = 'tenant' | 'reseller';

export interface BuiltInRole {
  name: string;
  scope: RoleScope;
  requireMfa: boolean;
  permissions: readonly Permission[];
}

/** Permissions a reseller-scoped role may ever hold; the API refuses anything else on reseller roles. */
export const RESELLER_PERMISSIONS: readonly Permission[] = [
  'subscribers.read',
  'subscribers.write',
  'subscribers.kick',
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
 * What a reseller may actually use: the reseller set ∩ what it and every reseller above it was given by its parent.
 * `chain` is top → this reseller; an absent list means "everything the level above has".
 */
export function effectiveResellerPermissions(
  chain: readonly { permissions?: readonly string[] | undefined }[],
): Permission[] {
  let keep: ReadonlySet<string> = new Set(RESELLER_PERMISSIONS);
  for (const r of chain) {
    if (!r.permissions) continue;
    const given = new Set(r.permissions);
    keep = new Set([...keep].filter((p) => given.has(p)));
  }
  return RESELLER_PERMISSIONS.filter((p) => keep.has(p));
}

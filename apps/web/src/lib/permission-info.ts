import type { Permission } from './auth';

export type PermissionGroup =
  | 'Customer accounts'
  | 'Plans & recharges'
  | 'Wallet & billing'
  | 'Sub-resellers & staff'
  | 'Cases'
  | 'Reports'
  | 'Network'
  | 'ISP administration';

export interface PermissionInfo {
  label: string;
  group: PermissionGroup;
  /** What a sign-in holding it can do. */
  allows: string;
  /** What changes in a reseller's panel when its parent takes it away. Reseller-grantable permissions only. */
  whenRemoved?: string;
}

export const PERMISSION_GROUPS: readonly PermissionGroup[] = [
  'Customer accounts',
  'Plans & recharges',
  'Wallet & billing',
  'Sub-resellers & staff',
  'Cases',
  'Reports',
  'Network',
  'ISP administration',
];

export const PERMISSION_INFO: Readonly<Record<Permission, PermissionInfo>> = {
  'subscribers.read': {
    label: 'View & search customers',
    group: 'Customer accounts',
    allows: 'Open the customer list, search, and see a customer’s profile, plan, expiry and status.',
    whenRemoved:
      'The Subscribers link under Subscriber Management is hidden. Most other customer actions stop working too, since they start from the list.',
  },
  'subscribers.write': {
    label: 'Add & edit customers',
    group: 'Customer accounts',
    allows:
      'Add customers and change their details: login and CPE password, status, MAC binding, bandwidth and quota. The expiry date by hand only for ISP staff and level 1; shortening it also needs “Cancel plan”.',
    whenRemoved:
      'Customers become read-only. The reseller can no longer add customers or change any of these fields.',
  },
  'subscribers.delete': {
    label: 'Delete customers',
    group: 'Customer accounts',
    allows: 'Delete a customer account.',
    whenRemoved: 'The Delete action is hidden; customers can still be suspended.',
  },
  'subscribers.kick': {
    label: 'Disconnect sessions',
    group: 'Customer accounts',
    allows: 'Disconnect a customer’s live session so the router signs them in again.',
    whenRemoved: 'The Disconnect button is hidden on customers and live sessions.',
  },
  'subscribers.cancel_plan': {
    label: 'Cancel plan',
    group: 'Customer accounts',
    allows:
      'End a customer’s running prepaid plan now, with a reason. The customer is disconnected and no money is returned. Also needed to shorten an expiry date or remove a plan by hand.',
    whenRemoved: 'Cancel plan is hidden, for it and every reseller below it; ask ISP staff.',
  },
  'subscribers.password.reveal': {
    label: 'View customer passwords',
    group: 'Customer accounts',
    allows: 'Reveal a customer’s PPPoE / hotspot password in plain text.',
    whenRemoved: 'Passwords stay hidden; they can still be reset.',
  },
  'subscribers.export': {
    label: 'Export customers',
    group: 'Customer accounts',
    allows: 'Download the customer list as Excel.',
    whenRemoved: 'The Export to Excel button is hidden.',
  },
  'kyc.view': {
    label: 'View KYC documents',
    group: 'Customer accounts',
    allows: 'Open uploaded KYC documents (Aadhaar, address proof, photo).',
  },
  'kyc.upload': {
    label: 'Upload KYC documents',
    group: 'Customer accounts',
    allows: 'Upload KYC documents for a customer.',
    whenRemoved: 'The upload control is hidden; customers can still be served without new documents.',
  },
  'kyc.verify': {
    label: 'Verify KYC',
    group: 'Customer accounts',
    allows: 'Mark uploaded KYC documents as verified or rejected.',
  },
  'sessions.read': {
    label: 'Live sessions',
    group: 'Customer accounts',
    allows: 'See who is online now, their IP, uptime and data usage.',
    whenRemoved: 'The Sessions page and the live status on customers are hidden.',
  },
  'plans.read': {
    label: 'View plans',
    group: 'Plans & recharges',
    allows: 'See the plans the reseller may sell, with price and speed.',
    whenRemoved: 'Plan lists are hidden. Recharging still needs a plan, so remove “Recharge customers” too.',
  },
  'plans.write': {
    label: 'Manage plans',
    group: 'Plans & recharges',
    allows:
      'Create and edit plans. A reseller creates and edits only its own plans, sold only in its branch.',
    whenRemoved: 'The reseller can no longer create or edit plans. Plans it already made keep selling.',
  },
  'recharges.create': {
    label: 'Recharge customers',
    group: 'Plans & recharges',
    allows: 'Purchase or renew a plan for a customer, paid from the reseller’s wallet.',
    whenRemoved:
      'Recharge and renew buttons are hidden. Customers can still pay online if the ISP allows it.',
  },
  'recharges.override': {
    label: 'Price override & discount',
    group: 'Plans & recharges',
    allows:
      'Change the customer price of a recharge (discount or plan value change), and set the reseller’s own customer prices under My prices.',
    whenRemoved: 'Recharges always use the plan’s set customer price.',
  },
  'billing.read': {
    label: 'View billing',
    group: 'Wallet & billing',
    allows: 'See the wallet, ledger, invoices, payment receipts and customer statements.',
    whenRemoved: 'The Wallet, Invoices and Payments pages are hidden.',
  },
  'billing.cash': {
    label: 'Collect payments',
    group: 'Wallet & billing',
    allows: 'Record cash or UPI collected from a customer.',
    whenRemoved: 'The Add payment action is hidden.',
  },
  'wallets.transfer': {
    label: 'Transfer balance',
    group: 'Wallet & billing',
    allows: 'Move wallet balance to sub-resellers and approve their top-up requests.',
    whenRemoved: 'The reseller can no longer fund its own sub-resellers; they must be funded from above.',
  },
  'wallets.refund': {
    label: 'Reverse & refund',
    group: 'Wallet & billing',
    allows:
      'Refund a recharge: the wallet that paid gets its money back and the expiry goes back. Below level 1 only within 24 hours, while the recharge still sets the customer’s expiry, and only when a wallet in its own branch paid (not online payments).',
    whenRemoved: 'The Refund button is hidden, for it and every reseller below it; ask ISP staff.',
  },
  'wallets.adjust': {
    label: 'Manual wallet adjustment',
    group: 'Wallet & billing',
    allows: 'Credit or debit a wallet by hand, with a reason.',
  },
  'resellers.read': {
    label: 'View sub-resellers',
    group: 'Sub-resellers & staff',
    allows: 'See the reseller’s own sub-resellers and their customer counts.',
    whenRemoved: 'The Resellers menu is hidden.',
  },
  'password_learning.manage': {
    label: 'Password learning',
    group: 'ISP administration',
    allows:
      'Open, extend or end a reseller’s password learning window (pending passwords learned at login), and reset a learned password to pending.',
    whenRemoved:
      'The window controls and Reset to pending are hidden; pending and learned lists stay readable.',
  },
  'resellers.write': {
    label: 'Manage sub-resellers',
    group: 'Sub-resellers & staff',
    allows:
      'Add, edit, suspend, move and delete sub-resellers, and set their permissions (never more than its own). Also set the reseller’s own customer prices under My prices.',
    whenRemoved:
      'Sub-resellers become read-only. “May add its own sub-resellers” must also be on for the reseller to add any.',
  },
  'users.read': {
    label: 'View staff logins',
    group: 'Sub-resellers & staff',
    allows: 'See the reseller’s staff sign-ins and their roles.',
    whenRemoved: 'The staff list is hidden.',
  },
  'users.write': {
    label: 'Manage staff logins',
    group: 'Sub-resellers & staff',
    allows: 'Add, edit and disable staff sign-ins and give them reseller roles.',
    whenRemoved: 'The reseller cannot add or change its own staff sign-ins.',
  },
  'branding.manage': {
    label: 'Own branding',
    group: 'Sub-resellers & staff',
    allows: 'Set the name and logo shown in the reseller’s panel and to its customers.',
    whenRemoved: 'The panel shows the branding inherited from above.',
  },
  'tickets.read': {
    label: 'View cases',
    group: 'Cases',
    allows: 'See complaint cases raised by or for the reseller’s customers.',
    whenRemoved: 'The Cases page is hidden.',
  },
  'tickets.write': {
    label: 'Add & update cases',
    group: 'Cases',
    allows: 'Open cases, add notes and change their status.',
    whenRemoved: 'Cases become read-only.',
  },
  'tickets.assign': {
    label: 'Assign cases',
    group: 'Cases',
    allows: 'Reassign a case to another person.',
    whenRemoved: 'Cases cannot be given to someone else; they stay with whoever has them.',
  },
  'reports.view': {
    label: 'Reports',
    group: 'Reports',
    allows: 'Open reports: renewals, collections, transactions, data usage and the rest.',
    whenRemoved: 'The Reports page is hidden.',
  },
  'audit.view': {
    label: 'Audit log',
    group: 'Reports',
    allows: 'See who changed what and when.',
  },
  'nas.read': {
    label: 'View routers',
    group: 'Network',
    allows: 'See the routers (NAS) the reseller’s customers connect through.',
    whenRemoved: 'The Routers page is hidden.',
  },
  'nas.write': {
    label: 'Manage routers',
    group: 'Network',
    allows: 'Add and edit the reseller’s own routers.',
    whenRemoved: 'Routers become read-only.',
  },
  'compliance.lookup': {
    label: 'Lawful lookup',
    group: 'ISP administration',
    allows: 'Find which customer held an IP address at a given time (law-enforcement requests).',
  },
  'compliance.export': {
    label: 'Compliance log downloads',
    group: 'ISP administration',
    allows: 'Filter and download session and NAT logs for a date range (law-enforcement requests).',
  },
  'imports.run': {
    label: 'Bulk import',
    group: 'ISP administration',
    allows: 'Import customers from Excel without wallet charges.',
  },
  'roles.write': {
    label: 'Manage roles',
    group: 'ISP administration',
    allows: 'Create and edit custom roles.',
  },
  'tenant.settings': {
    label: 'ISP settings',
    group: 'ISP administration',
    allows: 'Change ISP-wide settings, integrations and templates.',
  },
};

/**
 * Permissions a reseller may hold, in display order. Mirrors RESELLER_PERMISSIONS in @isp/shared (the API refuses
 * anything else), so keep the two in step.
 */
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
  'wallets.refund',
  'subscribers.cancel_plan',
  'subscribers.delete',
  'subscribers.export',
  'tickets.assign',
  'plans.write',
];
/**
 * ISP staff give these to level-1 resellers only; never inherited, never passed below level 1. Mirrors
 * L1_ONLY_PERMISSIONS in @isp/shared.
 */
export const L1_ONLY_PERMISSIONS: readonly Permission[] = [
  'subscribers.delete',
  'subscribers.export',
  'tickets.assign',
  'plans.write',
];
const L1_SET: ReadonlySet<Permission> = new Set(L1_ONLY_PERMISSIONS);
export const isL1Only = (p: Permission) => L1_SET.has(p);
/** Never inherited: off until ticked for each reseller itself. */
export const needsOwnTick = (p: Permission) =>
  p === 'wallets.refund' || p === 'subscribers.cancel_plan' || isL1Only(p);
const RESELLER_SET: ReadonlySet<Permission> = new Set(RESELLER_PERMISSIONS);
export const isResellerGrantable = (p: Permission) => RESELLER_SET.has(p);

const ALL = Object.keys(PERMISSION_INFO) as Permission[];

/** Permissions grouped in display order, optionally only those in `only`. */
export function groupedPermissions(
  only?: readonly Permission[],
): { group: PermissionGroup; items: Permission[] }[] {
  const keep = only ? new Set(only) : null;
  return PERMISSION_GROUPS.map((group) => ({
    group,
    items: ALL.filter((p) => PERMISSION_INFO[p].group === group && (!keep || keep.has(p))),
  })).filter((g) => g.items.length);
}

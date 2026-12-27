import type { ObjectId } from 'mongodb';
import type { EncryptedField, RoleScope } from '@isp/shared';
import type { TenantBilling, TenantGateways, TenantSms } from './billing/types.js';

export type UserType = 'superadmin' | 'staff' | 'reseller' | 'customer';
export type UserStatus = 'active' | 'locked' | 'disabled';

interface Standard {
  createdAt: Date;
  updatedAt: Date;
  createdBy: string;
  updatedBy: string;
}

export interface TenantDoc extends Standard {
  _id: ObjectId;
  slug: string;
  name: string;
  legalName: string;
  status: 'active' | 'suspended' | 'deleted';
  stateCode: string;
  gstin?: string;
  address: { line1: string; line2?: string; city: string; district?: string; state: string; pincode: string };
  contact?: { phone?: string; email?: string };
  branding?: { logoKey?: string; primaryColor?: string; domain?: string; subdomain?: string };
  /** Panel options set by the ISP admin. `showUpdates`: the sidebar Updates banner for all staff and resellers. */
  ui?: { showUpdates?: boolean };
  /** Turned on per ISP by the platform owner only (CLI `tenant-feature`); absent = off. */
  features?: { advancedAddressing?: boolean };
  /**
   * ISP apps (integration keys). resellerNasSecret / resellerKycFiles: false stops the reseller app API from
   * revealing router RADIUS secrets / opening KYC files (absent = allowed). Read on every call, so it applies at once
   * (CLI integration-setting).
   */
  integration?: { resellerNasSecret?: boolean; resellerKycFiles?: boolean };
  radius: {
    /** Absent = `reject`. */
    expiredMode?: 'reject' | 'walled';
    expiredRate: string;
    expiredAddressList: string;
    expiredSessionSecs: number;
    interimInterval: number;
  };
  radiusId?: number;
  /** The Master wallet (also found by `wallets.ownerId`). */
  walletId?: ObjectId;
  billing?: Partial<TenantBilling>;
  gateways?: TenantGateways;
  sms?: TenantSms;
  /** DPDP: the privacy notice customers accept; a new text is a new version. */
  privacy?: { notice: string; version: number; updatedAt: Date; updatedBy: string };
  /** Private networks (CIDR) the panel may reach router APIs in (VPN / management LAN). */
  routerApiNetworks?: string[];
  /** One-click onboarding never falls back to the unencrypted router API (default off). */
  requireEncryptedRouterApi?: boolean;
  version: number;
}

export interface UserDoc extends Standard {
  _id: ObjectId;
  tenantId: ObjectId | null;
  type: UserType;
  resellerId?: ObjectId;
  subscriberId?: ObjectId;
  name: string;
  phone?: string;
  email?: string;
  passwordHash?: string;
  totp?: {
    secret?: EncryptedField;
    enabled: boolean;
    enabledAt?: Date;
    pending?: EncryptedField;
    lastUsedStep?: number;
  };
  roleIds: ObjectId[];
  status: UserStatus;
  failedLogins: number;
  lockedUntil?: Date;
  lastLoginAt?: Date;
  /** Bumped on password change, disable, lock, logout-all: invalidates every access and refresh token. */
  tokenVersion: number;
  passwordChangedAt?: Date;
  /**
   * Reseller sign-ins only: the password set by the parent (on create or reset), encrypted so the reseller's own
   * owners and every parent above it can read it back. Removed as soon as the user picks their own password.
   */
  tempPassword?: EncryptedField;
  tempPasswordSetAt?: Date;
  /**
   * Reseller sign-ins only: the password the user chose themselves, encrypted (AAD `users.passwordCopy:<id>`) so
   * their reseller's owners and parents can still read it back. Replaced by `tempPassword` on a reset.
   */
  passwordCopy?: EncryptedField;
  passwordCopySetAt?: Date;
  /** Email/phone freed when the sign-in's reseller was deleted, kept for the record. */
  releasedContact?: { email?: string; phone?: string; at: Date };
  /** Panel preferences (dashboard configuration). */
  prefs?: { dashboardHidden?: string[]; dashboardOrder?: string[] };
}

export interface RoleDoc {
  _id: ObjectId;
  tenantId: ObjectId | null;
  name: string;
  scope: RoleScope;
  permissions: string[];
  builtIn: boolean;
  requireMfa: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface RefreshTokenDoc {
  _id: ObjectId;
  userId: ObjectId;
  tenantId: ObjectId | null;
  tokenHash: string;
  familyId: string;
  tokenVersion: number;
  mfa: 'ok' | 'enroll';
  userAgent?: string;
  ip?: string;
  createdAt: Date;
  expiresAt: Date;
  familyExpiresAt: Date;
  revokedAt?: Date;
  revokedReason?: 'rotated' | 'logout' | 'reuse' | 'password' | 'admin';
}

export interface RateLimitDoc {
  _id: string;
  count: number;
  expiresAt: Date;
}

/** An address pool on one router (H8 "Add IP Pool"); pushed to RouterOS /ip pool when the panel may write. */
export interface IpPoolDoc extends Standard {
  _id: ObjectId;
  tenantId: ObjectId;
  nasId: ObjectId;
  /** RouterOS pool name, also the plans' Framed-Pool. Unique per router. */
  name: string;
  /** Normalised network/prefix. */
  cidr: string;
  /** Hand out the network and broadcast addresses too (routed public blocks). */
  allIps: boolean;
  tag: 'private' | 'public';
  status: 'active' | 'inactive';
  /** Offered to plans and customers. */
  provisioning: boolean;
  /** The router's default pool for its tag: plans with an address type get it (at most one per router and tag). */
  default?: boolean;
  /** fixed: public addresses assigned one per subscriber (public_fixed plans); never pushed to the router. */
  use?: 'dynamic' | 'fixed';
  /** Made by New Hotspot, whose DHCP server on the router has this name too. */
  hotspot?: true;
  remark?: string;
  /**
   * The name the router was last read back with: what RADIUS sends. '' = never read back, so not given to customers.
   * Absent = in use as saved (added before this check, not a MikroTik router, or a fixed pool).
   */
  liveName?: string;
  /** The router's own addresses inside the block: never handed out. */
  ownIps?: string[];
  /** Last push to the router. manual: the panel cannot write there (paste the commands). */
  sync?: { state: 'synced' | 'manual' | 'failed'; at: Date; message?: string };
}

export interface NasDeviceDoc extends Standard {
  _id: ObjectId;
  tenantId: ObjectId;
  /** Reseller that added it (absent = the ISP's own); it and its ancestors manage it. */
  resellerId?: ObjectId;
  /** Root → parent of `resellerId`. */
  ancestors?: ObjectId[];
  name: string;
  /** Source IP of RADIUS packets; unset when deleted (kept in deletedIp) so the IP can be reused. */
  ip?: string;
  deletedIp?: string;
  radiusSecret: EncryptedField;
  coaPort: number;
  routerOsVersion?: '6' | '7';
  /** Absent on routers added before vendors were recorded = mikrotik. Setup script and live graphs: mikrotik only. */
  vendor?: 'mikrotik' | 'cisco' | 'juniper' | 'huawei' | 'other';
  /** LAN/gateway address its customers use (informational, H8 "Gateway IP Address"). */
  gatewayIp?: string;
  location?: { popName?: string; address?: string; lat?: number; lng?: number };
  description?: string;
  status: 'active' | 'disabled' | 'deleted';
  deletedAt?: Date;
  lastSeenAt?: Date;
  radiusId?: number;
  /** RouterOS API login for live graphs, ping and live speed (password encrypted, AAD `nas.api:<id>`). */
  api?: {
    enabled: boolean;
    host?: string;
    port: number;
    tls: boolean;
    username: string;
    password: EncryptedField;
  };
  /** Router ports shown with a live graph (uplink, OLT VLAN …). */
  monitorPorts?: { interface: string; label?: string }[];
  /** Last result of a RouterOS API call (written on change or at most once a minute). */
  apiHealth?: NasApiHealth;
  /** One-line install: the panel-generated setup script and its single-use link. */
  setup?: NasSetup;
  /** What the setup script found on the router (reported back after install). */
  discovered?: NasDiscovered;
  /** Last test CoA (Disconnect-Request for a session that does not exist) sent by the workers. */
  coaProbe?: NasCoaProbe;
  /** Last setup verification (rate limit: one per minute per router). */
  verifyAt?: Date;
  /** Last manual configuration verification: read-only check of a router configured by hand (no setup script). */
  manualConfig?: NasManualConfig;
  /** RouterOS v6 guided setup: commands the admin pastes step by step (no download), checked by manual verification. */
  guidedSetup?: NasGuidedSetup;
  /** First successful encrypted (api-ssl) login to this router: from then on the panel never uses the plain api. */
  apiTlsSince?: Date;
  /** Last one-click onboarding (API push with the engineer's login, which is never stored). */
  apiPush?: NasApiPush;
  /** One push at a time per router. */
  apiPushLockUntil?: Date;
  /** Hotspot profiles and DHCP servers the panel connected to RADIUS (ticked after "Add router", read back). */
  radiusServices?: { hotspotProfiles: string[]; dhcpServers: string[] };
  /** Is the router ready for customers, from the last look at it (hourly, and at every verification). */
  ready?: NasReady;
  version: number;
}

export interface NasReady {
  /** Last look; absent until the first one finished (then ok and reason are too). */
  at?: Date;
  ok?: boolean;
  /** Why not, for the admin ('' when ok). */
  reason?: string;
  /** Another RADIUS server is before ours for a connected service. */
  otherFirst?: boolean;
  /** What is expected to be connected to our RADIUS at the next look. */
  services?: { ppp: boolean; hotspotProfiles: string[]; dhcpServers: string[] };
  nextAt: Date;
  /** Looks in a row the router did not answer. */
  tries?: number;
  claimId?: string;
}

/**
 * One-click onboarding: what the push did with the engineer's login (never stored), and the readback ~60 s later
 * over the panel's own user.
 */
export interface NasApiPush {
  id: string;
  requestedAt: Date;
  requestedBy: string;
  /** configured: every step applied and the panel's own user logged in. */
  state: 'configured' | 'failed';
  /** The engineer's RouterOS user name (not a secret; the password is never kept). */
  username: string;
  routerOs?: string;
  /** The transport the push used. */
  transport?: { port: number; tls: boolean };
  /** Every login attempt in order: TLS first; plain only after TLS failed before a session came up. */
  attempts: { port: number; tls: boolean; kind: string }[];
  steps: { key: string; changed: boolean; note?: string }[];
  failedStep?: string;
  message: string;
  warnings: string[];
  /** The second readback over the panel's user (no engineer credential). */
  confirm?: {
    state: 'scheduled' | 'running' | 'ok' | 'failed';
    tries: number;
    nextAt?: Date;
    claimId?: string;
    at?: Date;
    message?: string;
  };
}

/**
 * The last generated guided (command-by-command) setup. Its API login is used by manual verification only while no
 * API login is saved; once it logs in it becomes the saved login and the password is removed from here.
 */
export interface NasGuidedSetup {
  generatedAt: Date;
  generatedBy: string;
  username: string;
  /** Encrypted, AAD `nas.api:<id>` (same as `api.password`); absent once taken into use. */
  password?: EncryptedField;
  port: number;
  /** false only with the admin's explicit consent to the unencrypted api. */
  tls: boolean;
  adoptedAt?: Date;
}

/**
 * Verification of a router configured by hand: read back over the saved API login, then a test CoA. Independent of
 * setup attempts (no isp-radius comments, marks or reports). Never written by automatic verification.
 */
export interface NasManualConfig {
  /** This run; the test CoA carries `manual:<id>` as its attemptId. */
  id: string;
  requestedAt: Date;
  requestedBy: string;
  /** checking: readback passed, test CoA not answered yet. */
  state: 'checking' | 'verified' | 'failed';
  checks: { key: string; state: 'ok' | 'fail' | 'skip' | 'pending'; detail: string }[];
  /** The API connection that was used (what it verified, never claimed beyond that). */
  transport?: { port: number; tls: boolean; pinned: boolean };
  routerOs?: string;
  /** Run by the one-click onboarding right after its push (else by an admin). */
  source?: 'api-push';
  probeRequestedAt?: Date;
  finishedAt?: Date;
  message?: string;
  /** requestedAt of the last run that passed (kept across later runs). */
  lastVerifiedAt?: Date;
}

export interface NasCoaProbe {
  requestedAt: Date;
  /** Setup attempt the test belongs to (automatic verification). */
  attemptId?: string;
  at?: Date;
  /** ack / nak: the router sent an authenticated reply (path and secret work); timeout: no reply. */
  result?: 'ack' | 'nak' | 'timeout' | 'error';
  errorCause?: number;
  latencyMs?: number;
  message?: string;
}

export interface NasApiHealth {
  ok: boolean;
  at: Date;
  /** RouterOsError kind of the last failure. */
  kind?: string;
  message?: string;
  /**
   * What the successful connection actually verified (CHR-017): TLS used, and whether the router's certificate was
   * checked against the setup's pinned fingerprint. Unset on records from before this was tracked.
   */
  tls?: boolean;
  pinned?: boolean;
  port?: number;
}

export interface NasSetupOptions {
  hotspotProfiles: string[];
  dhcpServers: string[];
  strictExpired: boolean;
  createApiUser: boolean;
  /** api-ssl for the panel (self-signed certificate if none; turned on for the panel IPs if off). */
  apiTls: boolean;
  /** Admin opted in to the unencrypted api (turned on for the panel IPs if off). */
  allowPlainApi: boolean;
  /** Admin opted in to limiting api / api-ssl services open to every address to the panel's IPs. */
  restrictApiService?: boolean;
  fallback?: { ip: string; secret: EncryptedField; authPort: number; acctPort: number };
}

export interface NasSetup {
  /** sha256 of the link token (hex); unset once the router has reported back. */
  tokenHash?: string;
  issuedAt: Date;
  issuedBy: string;
  /** The link can be fetched once, until then. */
  expiresAt: Date;
  fetchedAt?: Date;
  fetchedFrom?: string;
  /** This attempt's report. */
  reportedAt?: Date;
  /** Script sections that failed in this attempt's report (their previous config was kept). */
  errors?: string[];
  /**
   * Last attempt confirmed on the router (report or this attempt's mark, plus the panel's own config readback; or a
   * report without critical errors when there is no API login). Kept when a new link is issued.
   */
  completedAt?: Date;
  /** The panel's readback of the RADIUS-critical config over the API, for one attempt (CHR-012). */
  configCheck?: { attemptId: string; at: Date; ok: boolean; mismatches: string[] };
  /** This attempt's id; the script writes it into the RADIUS entry comments (" a=<id>"). */
  attemptId?: string;
  /** Random per-router marker in our certificates' names / common-names (ownership proof). Kept across attempts. */
  certMarker?: string;
  /** This attempt's suffix for newly created certificates. */
  certSuffix?: string;
  /** Proof that attempt ran: its report, or its mark read back from the router. */
  ranAttemptId?: string;
  ranAt?: Date;
  ranEvidence?: 'report' | 'router-mark';
  /** Automatic verification after the report (or after a download with no report): bounded retries. */
  autoVerify?: NasSetupAutoVerify;
  /** The admin cancelled this attempt as obsolete (its link and automatic verification stop; history is kept). */
  cancelledAt?: Date;
  cancelledBy?: string;
  options: NasSetupOptions;
  /** API login the script creates; becomes `api` when the router reports back (AAD `nas.api:<id>`). */
  pendingApi?: { username: string; password: EncryptedField };
}

export interface NasSetupAutoVerify {
  attemptId: string;
  reason: 'report' | 'no-report';
  state: 'scheduled' | 'running' | 'done' | 'failed';
  tries: number;
  /** Due time while scheduled; reclaim time while running; unset when done / failed. */
  nextAt?: Date;
  claimedAt?: Date;
  claimId?: string;
  lastAt?: Date;
  message?: string;
}

export interface NasDiscovered {
  at: Date;
  /** Client address of the report: the forwarded address when the proxy is trusted (TRUST_PROXY), else the peer. */
  seenFrom: string;
  /** TCP peer of the report (a reverse proxy when there is one). Never a reason to change the router's NAS IP. */
  httpPeer?: string;
  /** The report carried X-Forwarded-For from a peer not in TRUST_PROXY: the router's own address is unknown. */
  proxyUntrusted?: boolean;
  identity?: string;
  version?: string;
  board?: string;
  pools: string[];
  hotspotProfiles: string[];
  dhcpServers: string[];
  pppoeInterfaces: string[];
  /** Busiest running uplink-type interfaces, busiest first. */
  uplinks: string[];
  api: { port: number; disabled: boolean; openToAll: boolean };
  apiSsl: {
    port: number;
    disabled: boolean;
    certificate: boolean;
    /** The assigned certificate is ours (marker match). */
    managed?: boolean;
    /** Its SHA-256 fingerprint from the (certificate-checked) report: pinned for api-ssl connections when managed. */
    fingerprint?: string;
  };
  /** The registered IP is not an address on the router (it is behind NAT); src-address was left to routing. */
  natted: boolean;
  apiEnabledByScript: boolean;
  errors: string[];
}

export const PLAN_ADDRESS_TYPES = ['private_dynamic', 'public_dynamic', 'public_fixed'] as const;
export type PlanAddressType = (typeof PLAN_ADDRESS_TYPES)[number];

export interface PlanDoc extends Standard {
  _id: ObjectId;
  tenantId: ObjectId;
  /**
   * A top-level reseller's own plan (made while the ISP gives it Manage plans): sold only in that reseller's
   * branch, and recharges on it debit nothing from that reseller's wallet. Absent = ISP plan.
   */
  resellerId?: ObjectId;
  name: string;
  description?: string;
  downloadKbps: number;
  uploadKbps: number;
  burst?: {
    downloadKbps: number;
    uploadKbps: number;
    thresholdDownloadKbps: number;
    thresholdUploadKbps: number;
    timeSecs: number;
  };
  /** MikroTik rate string sent as Mikrotik-Rate-Limit, derived from the speeds above. */
  rateLimit: string;
  dataCapBytes?: number;
  fup?: { downloadKbps: number; uploadKbps: number };
  fupRate?: string;
  fupCycle?: 'billing_cycle' | 'calendar_month';
  validityDays: number;
  /** Address from the login router's default pool of this kind (docs/design/per-router-ip-pools.md). */
  addressType?: PlanAddressType;
  /** Legacy: one RouterOS pool name sent as Framed-Pool on every router (never together with addressType). */
  ipPool?: string;
  simUse: number;
  billingTypes: ('prepaid' | 'postpaid')[];
  pricePaise: number;
  gstRatePercent: number;
  hsnSac: string;
  extraAttributes: { attribute: string; op: ':=' | '=' | '+='; value: string }[];
  status: 'active' | 'archived';
  radiusId?: number;
  version: number;
}

/** `learn_window`: a reseller's password learning window (entityId = the reseller). */
export type OutboxEntity = 'tenant' | 'nas' | 'plan' | 'subscriber' | 'learn_window';

/**
 * A change that must reach PostgreSQL. The worker reads the entity's current MongoDB state when it processes the
 * row (latest state wins), so rows carry no copy of the data and no secrets.
 */
export interface OutboxDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  entity: OutboxEntity;
  entityId: ObjectId;
  coa?: { action: 'update' | 'disconnect'; reason: CoaReason };
  /** entity 'nas': after the sync, send the router a test Disconnect-Request (setup verification). */
  coaProbe?: true;
  /** The nas_devices.coaProbe.requestedAt this row was queued for: older results never overwrite a newer request. */
  coaProbeRequestedAt?: Date;
  status: 'pending' | 'processing' | 'done';
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil?: Date;
  lastError?: string;
  createdAt: Date;
  doneAt?: Date;
}

export type ResellerStatus = 'active' | 'suspended' | 'deleted';

export interface ResellerDoc extends Standard {
  _id: ObjectId;
  tenantId: ObjectId;
  /**
   * "Auto-add routers" on: any MikroTik that runs this reseller's self-register command is added under it. Only the
   * token is looked up by SHA-256 and kept encrypted (AAD `resellers.routerEnroll:<id>`) to show the command again.
   * Absent = off.
   */
  routerEnroll?: { tokenHash: string; token: EncryptedField; createdAt: Date; createdBy: string };
  /** null = directly under the ISP. */
  parentId: ObjectId | null;
  /** Root → parent; [] at the top level. */
  ancestors: ObjectId[];
  /** ancestors.length + 1 */
  level: number;
  /** R-0001, unique within the tenant. */
  code: string;
  name: string;
  ownerName: string;
  phone?: string;
  email?: string;
  gstin?: string;
  address?: { line1?: string; city?: string; district?: string; state?: string; pincode?: string };
  /** Created with the wallet (WP 3.3). */
  walletId?: ObjectId;
  creditLimitPaise: number;
  canCreateSubResellers: boolean;
  /**
   * How this reseller's wallet pays for a recharge, set by its parent (staff for level 1). Absent = `prepaid`:
   * the per-plan wallet price. `revenue_share`: `shareBp` / 10,000 of the plan price (excl. GST).
   */
  walletModel?: 'prepaid' | 'revenue_share';
  /** Basis points debited under revenue share (4000 = 40 %). */
  shareBp?: number;
  /**
   * Level 1 only, set by ISP staff: its users may bulk-import customers from Excel (no wallet charge). Meant for
   * moving an existing customer base in; switched off again once the migration is done.
   */
  importEnabled?: boolean;
  /**
   * Reseller permissions its parent (ISP staff for level 1) allows it. Absent = everything the level above has.
   * Its sign-ins get their role permissions ∩ this ∩ the list of every reseller above it.
   */
  permissions?: string[];
  /** F-8: name and logo shown in this reseller's panel and to its customers (inherited by sub-resellers). */
  branding?: { name?: string; logo?: { key: string; mimeType: string; sha256: string } };
  /** Suspended blocks the reseller's panel and new recharges in its whole branch; customers stay online. */
  status: ResellerStatus;
  /**
   * Password learning window (docs/design/password-learning.md): its pending customers' passwords are learned at
   * login from its own routers until `until` (or `endedAt`). Opened, extended and ended by ISP admins only.
   */
  passwordLearning?: PasswordLearningWindow;
  suspendReason?: string;
  deletedAt?: Date;
  version: number;
}

export type PasswordLearningMode = 'confirm' | 'trust_first';
export const PASSWORD_LEARNING_MODES: readonly PasswordLearningMode[] = ['confirm', 'trust_first'];
export interface PasswordLearningWindow {
  mode: PasswordLearningMode;
  until: Date;
  openedBy: string;
  openedAt: Date;
  endedAt?: Date;
}
/** Open now: not ended and not past its end date. */
export const learningOpen = (
  w: PasswordLearningWindow | undefined,
  now = new Date(),
): w is PasswordLearningWindow => !!w && !w.endedAt && w.until > now;

/**
 * `inactive`: can log in like `active` (RADIUS allows it), shown apart. `new`: imported before activation; RADIUS
 * rejects it until a plan is assigned (recharge or edit), which makes it `active`. `terminated`: service ended; RADIUS
 * rejects it and it is not recharged until staff activate it.
 */
export const SUBSCRIBER_STATUSES = [
  'active',
  'inactive',
  'new',
  'suspended',
  'disabled',
  'terminated',
  'deleted',
] as const;
export type SubscriberStatus = (typeof SUBSCRIBER_STATUSES)[number];
/** Every status but `deleted`: what API views, filters and the import accept. */
export const LIVE_SUBSCRIBER_STATUSES = [
  'active',
  'inactive',
  'new',
  'suspended',
  'disabled',
  'terminated',
] as const;

/**
 * How the customer connects (WP 5.9): `pppoe` username/password over PPP; `hotspot` MikroTik Hotspot login page;
 * `static` static IP over IPoE, authorised by MAC (`network.macLock` and `network.staticIp` required).
 */
export type ConnectionType = 'pppoe' | 'hotspot' | 'static';
export const CONNECTION_TYPES: readonly ConnectionType[] = ['pppoe', 'hotspot', 'static'];
/** Documents written before connection types have none: they are PPPoE. */
export const connectionTypeOf = (s: { connectionType?: ConnectionType | undefined }): ConnectionType =>
  s.connectionType ?? 'pppoe';

export interface SubscriberDoc extends Standard {
  _id: ObjectId;
  tenantId: ObjectId;
  resellerId: ObjectId | null;
  ancestors: ObjectId[];
  customerNo: string;
  /** Login username (PPPoE / Hotspot; account id for static IP); moved to deletedUsername on delete. */
  username?: string;
  deletedUsername?: string;
  /** Absent only while `passwordState` is `pending` (password learning). */
  pppoePassword?: EncryptedField;
  /** Absent = set by staff or import. `pending`: no password yet; `learned`: learned at login. */
  passwordState?: 'pending' | 'learned';
  /** Bumped by "reset to pending": a learn for an older epoch is ignored. */
  learnEpoch?: number;
  learned?: { at: Date; mac?: string; mode: PasswordLearningMode; nas?: string };
  name: string;
  phone: string;
  altPhone?: string;
  email?: string;
  address: {
    line1: string;
    line2?: string;
    city: string;
    district?: string;
    state: string;
    stateCode: string;
    pincode: string;
    lat?: number;
    lng?: number;
  };
  gstin?: string;
  billingType: 'prepaid' | 'postpaid';
  planId?: ObjectId;
  expiresAt?: Date;
  /** First day of service (set by import for migrated customers). */
  activatedAt?: Date;
  status: SubscriberStatus;
  suspendReason?: string;
  /** Absent = `pppoe` (see connectionTypeOf). */
  connectionType?: ConnectionType;
  network: {
    staticIp?: string;
    /** public_fixed: staticIp was assigned from this fixed pool, routed to this router (only it may log them in). */
    fixedPoolId?: ObjectId;
    fixedNasId?: ObjectId;
    /**
     * Paid online for a Public fixed plan, but no address could be assigned (the router's pools filled up after the
     * link was made): staff are alerted (insights) until an address is assigned from the Fixed IP card.
     */
    fixedIpPending?: { nasId: ObjectId | null; at: Date };
    macLock?: string;
    simUse?: number;
    popName?: string;
    /**
     * Reset MAC ID: the lock was cleared and binds to the MAC of the first login accepted after `since` (learned
     * from RADIUS by the API's MAC bind sweep). Removed once bound, or when the lock is edited or deleted.
     */
    macBindPending?: { since: Date; by: string };
  };
  fup?: { active: boolean; cycleStart?: Date; usedBytes?: number };
  kyc: {
    status: 'pending' | 'verified' | 'rejected';
    cafNo?: string;
    aadhaarLast4?: string;
    /** Who verified or rejected, when, and why (rejection reason / remark). */
    decidedBy?: string;
    decidedAt?: Date;
    note?: string;
  };
  tags: string[];
  notes?: string;
  /** Lower-case prefix tokens (name words, username, phone, customer no.) for indexed search. */
  search: string[];
  radiusId?: number;
  syncStatus: 'synced' | 'pending' | 'error';
  importBatchId?: ObjectId;
  /** Customer portal (Step 4). No passwordHash = sign in with the PPPoE password until one is set. */
  portal?: SubscriberPortal;
  /** DPDP consent: the privacy notice version accepted, when and how. */
  consent?: {
    version: number;
    at: Date;
    via: 'portal' | 'caf' | 'staff';
    ip?: string;
    by?: string;
    note?: string;
  };
  deletedAt?: Date;
  version: number;
}

export interface SubscriberPortal {
  passwordHash?: string;
  /** Bumped on password set/reset; ends every portal session. */
  tokenVersion: number;
  failedLogins?: number;
  lockedUntil?: Date;
  lastLoginAt?: Date;
}

/** One signed-in portal browser. The cookie holds a random token; only its peppered HMAC is stored. */
export interface PortalSessionDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  subscriberId: ObjectId;
  tokenHash: string;
  tokenVersion: number;
  ip: string;
  userAgent?: string;
  createdAt: Date;
  lastSeenAt: Date;
  /** Sliding idle expiry, capped at createdAt + absolute lifetime; TTL index removes the row. */
  expiresAt: Date;
}

export type TicketStatus = 'open' | 'in_progress' | 'waiting_customer' | 'resolved' | 'closed';
export type TicketCategory =
  'no_internet' | 'slow_speed' | 'billing' | 'plan_change' | 'relocation' | 'other';
export type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface TicketActor {
  type: 'staff' | 'reseller' | 'customer' | 'superadmin' | 'system';
  id: string;
  name: string;
}

/** Support ticket (WP 4.3). `ancestors` = the customer's reseller chain, so a reseller sees its branch's tickets. */
export interface TicketDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  number: string;
  subscriberId: ObjectId | null;
  ancestors: ObjectId[];
  subject: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  assignee: { id: ObjectId; name: string } | null;
  source: 'portal' | 'staff' | 'reseller';
  openedBy: TicketActor;
  messageCount: number;
  lastActivityAt: Date;
  /** First reply visible to the customer from staff or a reseller (response-time reports). */
  firstResponseAt?: Date;
  resolvedAt?: Date;
  closedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

/** Ticket timeline: messages, internal notes and status/assignment changes. Customers never see internal rows. */
export interface TicketEventDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  ticketId: ObjectId;
  kind: 'message' | 'note' | 'status' | 'assign' | 'priority';
  body?: string;
  from?: string;
  to?: string;
  author: TicketActor;
  createdAt: Date;
}

export type CoaReason =
  | 'plan_change'
  | 'renewal'
  | 'fup'
  | 'kick'
  | 'suspend'
  | 'network'
  | 'password'
  | 'delete'
  | 'expired'
  /** The same device started a new session: its old one is dropped if the router still has it. */
  | 'replaced';

export interface CoaLogDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  subscriberId: ObjectId;
  username: string;
  nasIp: string;
  type: 'coa' | 'disconnect';
  attributes?: Record<string, string>;
  /** `skipped_unsupported`: static IP (DHCP) sessions take no CoA; the next lease renewal (≤ 1 h) applies it. */
  result: 'ack' | 'nak' | 'timeout' | 'skipped_offline' | 'skipped_unsupported' | 'error';
  errorCause?: number;
  latencyMs?: number;
  trigger: { type: CoaReason; refId?: ObjectId };
  createdAt: Date;
}

export interface ImportBatchDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  /** Set when a reseller imported (its batches are visible in its branch). Each row carries its own owner. */
  resellerId?: ObjectId;
  source: 'excel';
  fileName: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  counts: { read: number; valid: number; created: number; failed: number };
  /** First 10,000 problems: validation at upload, then creation failures. Excel row numbers. */
  errors: { row: number; column?: string; message: string }[];
  leaseUntil?: Date;
  createdBy: string;
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
}

export interface ImportRowDoc {
  _id: ObjectId;
  batchId: ObjectId;
  tenantId: ObjectId;
  row: number;
  /** Owner from the row's reseller_code (or the importing reseller). Absent = the batch's owner (older rows). */
  resellerId?: ObjectId;
  /** Root → owner, owner included. */
  ancestors?: ObjectId[];
  /** Validated input; the PPPoE password is field-encrypted while it waits (absent for a pending password). */
  input: Omit<import('./subscriber-write.js').NewSubscriber, 'pppoePassword'> & {
    pppoePassword?: EncryptedField;
  };
  status: 'pending' | 'done' | 'failed';
  error?: string;
  createdAt: Date;
}

/** Append-only (BACKEND_SCHEMA §4.6). Only changed fields are kept; secrets are replaced before writing. */
export interface AuditLogDoc {
  _id: ObjectId;
  tenantId: ObjectId | null;
  actor: { id: string; type: string; name: string };
  action: string;
  entity: { type: string; id: string | null };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
  requestId?: string;
  createdAt: Date;
}

export type KycKind =
  | 'aadhaar'
  | 'pan'
  | 'voter_id'
  | 'passport'
  | 'driving_licence'
  | 'photo'
  | 'caf_signed'
  | 'address_proof'
  | 'other';

/** One identity/CAF file of a subscriber. The file lives encrypted in the private store under `storageKey`. */
export interface KycDocumentDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  subscriberId: ObjectId;
  /** The subscriber's owner chain (reseller ancestors + owner) for branch scoping. */
  ancestors: ObjectId[];
  kind: KycKind;
  storageKey: string;
  sha256: string;
  mimeType: string;
  sizeBytes: number;
  fileName?: string;
  /** e.g. XXXX-XXXX-1234; full Aadhaar numbers are never stored. */
  maskedNumber?: string;
  uploadedBy: string;
  uploadedVia: 'staff' | 'reseller' | 'portal' | 'import';
  /** Removed from view (wrong file); the object is deleted from storage, the row stays for the audit trail. */
  removed?: { by: string; at: Date; reason: string };
  createdAt: Date;
}

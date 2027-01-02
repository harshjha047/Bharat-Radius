import 'reflect-metadata';
import { Controller, Inject, RequestMethod, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { ModuleRef } from '@nestjs/core';
import { BillingSettingsController } from '../billing/settings.js';
import { InvoicesController } from '../billing/invoices.js';
import { PaymentsController } from '../billing/payments.js';
import { BulkRenewController } from '../billing/bulk-renew.js';
import { RechargesController } from '../billing/recharges.js';
import { TopupRequestsController } from '../billing/topup-requests.js';
import { WalletsController } from '../billing/wallets.js';
import { KycController } from '../documents/kyc.js';
import { ENDPOINT, Endpoint, type EndpointOptions, type MoneyKind } from '../http/endpoint.js';
import { IpPoolsController } from '../network/ip-pools.js';
import { FixedIpController } from '../subscribers/fixed-ip.js';
import { NasController } from '../network/nas.js';
import { PlanExcelController } from '../network/plans-excel.js';
import { PlansController } from '../network/plans.js';
import { RadiusLogController } from '../sessions/radius-log.js';
import { RouterLiveController } from '../network/router-live.js';
import { RouterReadyController } from '../network/router-ready.js';
import { RouterServicesController } from '../network/router-services.js';
import { RouterSetupController } from '../network/router-setup.js';
import { PortalAdminController } from '../portal/portal.js';
import { PrivacyController } from '../portal/privacy.js';
import { ReportsController } from '../reports/reports.js';
import { BrandingController } from '../resellers/branding.js';
import { MoveController } from '../resellers/move.js';
import { PasswordLearningController } from '../resellers/password-learning.js';
import { ResellersController } from '../resellers/resellers.js';
import { SessionsController } from '../sessions/sessions.js';
import { PasswordImportController } from '../subscribers/password-import.js';
import { SubscribersController } from '../subscribers/subscribers.js';
import { RolesController, UsersController } from '../users/users.controller.js';

/**
 * Panel parity for the reseller app API: these panel handlers, unchanged (same service call, schemas, audit and
 * access log, response), also answer under /api/v1/integrations/reseller/<panel path> (subscribers/… →
 * customers/…) for `reseller` and `staff` keys. Auth, X-Reseller-Id, rights and branch scope are the reseller
 * routes' (IntegrationAuth.resellerContext); GET is a read, anything else a write (X-Reseller-Id required).
 * `idempotent`: money and payment-link POSTs, Idempotency-Key required (IdempotencyInterceptor).
 * `sensitive`: counted with password/KYC calls (limits, bulk alert).
 * `highImpact`: counted toward the key's high-impact alert. `money`: counted against the key's money cap per hour.
 * Not mirrored (see docs/runbooks/integrations.md): tickets (Samadhan owns them); panel users' password, 2FA and
 * lock (sign-in credentials); platform-only routes; the ones reseller-api.ts already wraps.
 */
interface Mirror {
  c: Type<object>;
  m: string;
  idempotent?: true;
  sensitive?: true;
  /** Counted toward the key's high-impact alert. */
  highImpact?: true;
  /** Moves money: counted against the key's money cap (amount from the result). */
  money?: MoneyKind;
}

export const MIRRORS: readonly Mirror[] = [
  // Customers
  { c: SubscribersController, m: 'expiring' },
  { c: SubscribersController, m: 'summary' },
  { c: SubscribersController, m: 'coaLog' },
  { c: SubscribersController, m: 'cancelPlan' },
  { c: SessionsController, m: 'usage' },
  { c: SessionsController, m: 'device' },
  { c: SessionsController, m: 'authLog' },
  { c: KycController, m: 'caf', sensitive: true },
  { c: PrivacyController, m: 'consent' },
  { c: PrivacyController, m: 'record' },
  { c: PortalAdminController, m: 'reset' },
  { c: RouterLiveController, m: 'liveSpeed' },
  // Bulk PPPoE password change: one call changes up to 5,000 credentials.
  { c: PasswordImportController, m: 'import', sensitive: true, highImpact: true },
  // Sessions
  { c: SessionsController, m: 'summary' },
  { c: SessionsController, m: 'traffic' },
  { c: SessionsController, m: 'activity' },
  { c: SessionsController, m: 'lookup' },
  // Billing, invoices, payments, recharges
  { c: BillingSettingsController, m: 'summary' },
  { c: BillingSettingsController, m: 'notifications' },
  { c: InvoicesController, m: 'list' },
  { c: InvoicesController, m: 'get' },
  { c: InvoicesController, m: 'pdf' },
  { c: InvoicesController, m: 'creditNote', idempotent: true, highImpact: true, money: 'credit_note' },
  { c: PaymentsController, m: 'list' },
  { c: PaymentsController, m: 'get' },
  { c: PaymentsController, m: 'cash', idempotent: true, highImpact: true, money: 'cash' },
  { c: PaymentsController, m: 'link', idempotent: true, highImpact: true },
  { c: RechargesController, m: 'list' },
  { c: RechargesController, m: 'quote' },
  { c: RechargesController, m: 'get' },
  { c: RechargesController, m: 'create', idempotent: true, highImpact: true, money: 'recharge' },
  { c: BulkRenewController, m: 'preview' },
  // One call for the high-impact alert; the money cap checks its whole total before it runs.
  { c: BulkRenewController, m: 'bulk', idempotent: true, highImpact: true, money: 'recharge' },
  { c: RechargesController, m: 'refund', idempotent: true, highImpact: true, money: 'refund' },
  // Wallets, ledger, top-up requests
  { c: WalletsController, m: 'list' },
  { c: WalletsController, m: 'mine' },
  { c: WalletsController, m: 'get' },
  { c: WalletsController, m: 'ledger' },
  { c: WalletsController, m: 'report' },
  { c: WalletsController, m: 'patch', highImpact: true },
  { c: WalletsController, m: 'transfer', idempotent: true, highImpact: true, money: 'transfer' },
  { c: WalletsController, m: 'getRates' },
  { c: WalletsController, m: 'putRates' },
  { c: TopupRequestsController, m: 'list' },
  { c: TopupRequestsController, m: 'create', idempotent: true, highImpact: true },
  { c: TopupRequestsController, m: 'approve', idempotent: true, highImpact: true, money: 'topup_approve' },
  { c: TopupRequestsController, m: 'reject', idempotent: true, highImpact: true },
  { c: TopupRequestsController, m: 'cancel', idempotent: true, highImpact: true },
  // Plans (writes are level-1 only through the derivation)
  { c: PlansController, m: 'get' },
  { c: PlansController, m: 'create' },
  { c: PlansController, m: 'update' },
  { c: PlanExcelController, m: 'template' },
  { c: PlanExcelController, m: 'import' },
  // Resellers and branding
  { c: ResellersController, m: 'activity' },
  // Password learning: window and lists are readable (never a password); opening it is ISP staff only.
  { c: PasswordLearningController, m: 'view' },
  { c: PasswordLearningController, m: 'list' },
  { c: MoveController, m: 'view' },
  { c: MoveController, m: 'export' },
  { c: MoveController, m: 'checkList' },
  { c: ResellersController, m: 'suspend', highImpact: true },
  { c: ResellersController, m: 'activate', highImpact: true },
  { c: ResellersController, m: 'move', highImpact: true },
  { c: ResellersController, m: 'remove', highImpact: true },
  { c: BrandingController, m: 'setLogo' },
  { c: BrandingController, m: 'removeLogo' },
  // Panel users of the branch (not their sign-in credentials)
  { c: UsersController, m: 'list' },
  { c: UsersController, m: 'get' },
  { c: UsersController, m: 'create', highImpact: true },
  { c: UsersController, m: 'update', highImpact: true },
  { c: RolesController, m: 'list' },
  // Reports
  { c: ReportsController, m: 'insightsSummary' },
  { c: ReportsController, m: 'gstr1' },
  { c: ReportsController, m: 'gstr1Download' },
  // Routers, pools, router setup and diagnostics
  { c: NasController, m: 'target' },
  { c: NasController, m: 'history' },
  { c: NasController, m: 'remove', highImpact: true },
  { c: RouterLiveController, m: 'getApi' },
  { c: RouterLiveController, m: 'putApi' },
  { c: RouterLiveController, m: 'info' },
  { c: RouterLiveController, m: 'interfaces' },
  { c: RouterLiveController, m: 'online' },
  { c: RouterLiveController, m: 'ping' },
  { c: RouterLiveController, m: 'traffic' },
  { c: RouterLiveController, m: 'speed' },
  { c: RouterLiveController, m: 'uplinkPorts' },
  { c: RouterLiveController, m: 'detectUplinks' },
  { c: RouterServicesController, m: 'list' },
  { c: RouterServicesController, m: 'connect', highImpact: true },
  { c: RouterServicesController, m: 'createHotspot', highImpact: true },
  { c: RouterReadyController, m: 'putFirst', highImpact: true },
  { c: IpPoolsController, m: 'list' },
  { c: IpPoolsController, m: 'create' },
  { c: IpPoolsController, m: 'script' },
  { c: IpPoolsController, m: 'sync' },
  { c: IpPoolsController, m: 'reconnect', highImpact: true },
  { c: FixedIpController, m: 'free' },
  { c: FixedIpController, m: 'assign' },
  { c: FixedIpController, m: 'release' },
  { c: IpPoolsController, m: 'names' },
  { c: IpPoolsController, m: 'staticIps' },
  { c: IpPoolsController, m: 'check' },
  { c: IpPoolsController, m: 'update' },
  { c: IpPoolsController, m: 'remove' },
  { c: RouterSetupController, m: 'issue' },
  { c: RouterSetupController, m: 'cancel' },
  { c: RouterSetupController, m: 'guided' },
  { c: RouterSetupController, m: 'manualVerify' },
  { c: RouterSetupController, m: 'push', highImpact: true },
  { c: RouterSetupController, m: 'remove' },
  { c: RouterSetupController, m: 'status' },
  { c: RouterSetupController, m: 'verify' },
  { c: RouterSetupController, m: 'enrollGet', sensitive: true, highImpact: true },
  { c: RouterSetupController, m: 'enrollSet' },
  { c: RadiusLogController, m: 'list' },
  { c: RadiusLogController, m: 'summary' },
  { c: RadiusLogController, m: 'why' },
  { c: RadiusLogController, m: 'tail' },
  { c: RadiusLogController, m: 'problems' },
  { c: RadiusLogController, m: 'address' },
];

/** The panel route of a handler: method and path without the /api/v1 prefix. */
export function panelRoute(c: Type<object>, m: string): { method: string; path: string } {
  const fn = (c.prototype as Record<string, object>)[m];
  if (!fn) throw new Error(`reseller mirror: ${c.name}.${m} does not exist`);
  const join = (...p: unknown[]) =>
    p
      .map((x) => String(x ?? '').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)
      .join('/');
  return {
    method: RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod]!,
    path: join(Reflect.getMetadata(PATH_METADATA, c), Reflect.getMetadata(PATH_METADATA, fn)),
  };
}

/** Reseller app path for a panel path (customers instead of subscribers, as the other reseller routes). */
export const mirrorPath = (panelPath: string) => panelPath.replace(/^subscribers(\/|$)/, 'customers$1');

@Controller('integrations/reseller')
export class ResellerMirrorController {
  constructor(@Inject(ModuleRef) private readonly refs: ModuleRef) {}

  /** The panel controller instance (the same singleton the panel route uses). */
  panel<T extends object>(c: Type<T>): T {
    return this.refs.get(c, { strict: false });
  }
}

const SKIP = new Set<unknown>([PATH_METADATA, METHOD_METADATA, ENDPOINT]);

for (const x of MIRRORS) {
  const proto = x.c.prototype as Record<string, (...a: unknown[]) => unknown>;
  const panelFn = proto[x.m]!;
  const opts = Reflect.getMetadata(ENDPOINT, panelFn) as EndpointOptions | undefined;
  if (!opts) throw new Error(`reseller mirror: ${x.c.name}.${x.m} has no @Endpoint`);
  if ((opts.auth ?? 'session') !== 'session' || opts.platformOnly)
    throw new Error(`reseller mirror: ${x.c.name}.${x.m} is not a staff session route`);
  const { method, path } = panelRoute(x.c, x.m);
  const name = `${x.c.name}_${x.m}`;
  const mirrorProto = ResellerMirrorController.prototype as unknown as Record<string, unknown>;
  const fn = function (this: ResellerMirrorController, ...args: unknown[]) {
    return panelFn.apply(this.panel(x.c), args);
  };
  Object.defineProperty(fn, 'name', { value: name });
  // Same parameters (@Ctx, @Param, @Body, @Req, @Res …), status code and headers as the panel handler.
  for (const k of Reflect.getMetadataKeys(panelFn) as unknown[])
    if (!SKIP.has(k)) Reflect.defineMetadata(k, Reflect.getMetadata(k, panelFn), fn);
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, x.c, x.m) as unknown;
  if (args) Reflect.defineMetadata(ROUTE_ARGS_METADATA, args, ResellerMirrorController, name);
  const types = Reflect.getMetadata('design:paramtypes', x.c.prototype, x.m) as unknown;
  if (types) Reflect.defineMetadata('design:paramtypes', types, ResellerMirrorController.prototype, name);
  const desc: PropertyDescriptor = { value: fn, writable: true, configurable: true, enumerable: false };
  Object.defineProperty(mirrorProto, name, desc);
  const requestMethod = RequestMethod[method as keyof typeof RequestMethod];
  Reflect.defineMetadata(PATH_METADATA, mirrorPath(path), fn);
  Reflect.defineMetadata(METHOD_METADATA, requestMethod, fn);
  Endpoint({
    ...opts,
    auth: 'integration',
    csrf: false,
    summary: `${opts.summary ?? ''} (panel ${method} /${path})`,
    tags: ['integrations-reseller'],
    integration: {
      scope: 'reseller',
      actor: true,
      reseller: method === 'GET' ? 'read' : 'write',
      ...(x.idempotent ? { idempotent: true } : {}),
      ...(x.sensitive ? { sensitive: true } : {}),
      ...(x.highImpact ? { highImpact: true } : {}),
      ...(x.money ? { money: x.money } : {}),
    },
  })(mirrorProto, name, desc);
}

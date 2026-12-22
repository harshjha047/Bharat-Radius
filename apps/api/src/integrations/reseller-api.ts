import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ObjectId } from 'mongodb';
import { z } from 'zod';
import type { MongoHandle, TenantDoc } from '@isp/db-mongo';
import { AuditService } from '../audit/audit.js';
import { actorOf, type AuthContext } from '../auth/context.js';
import { KycService, docView, fileNameOf, kycView, uploadQuery } from '../documents/kyc.js';
import { forbidden, notFound } from '../errors.js';
import { Ctx, Endpoint } from '../http/endpoint.js';
import { idParams, objectId, okResponse, page } from '../http/schemas.js';
import { MONGO } from '../infra/infra.module.js';
import {
  NasService,
  createBody as nasCreateBody,
  listQuery as nasListQuery,
  nasSecretView,
  nasView,
  updateBody as nasUpdateBody,
} from '../network/nas.js';
import { PlansService, listQuery as planListQuery, planView } from '../network/plans.js';
import { rangeQuery } from '../reports/period.js';
import { ReportsService, downloadQuery, nameParams, reportView } from '../reports/reports.js';
import { BrandingService, nameBody, ownView } from '../resellers/branding.js';
import {
  ResellersService,
  createBody as resellerCreateBody,
  createdView,
  detailView,
  listQuery as resellerListQuery,
  resellerView,
  updateBody as resellerUpdateBody,
} from '../resellers/resellers.js';
import { SessionsService, historyQuery, liveQuery, sessionsPage } from '../sessions/sessions.js';
import { SubscriberExcel, attach, exportQuery, istDay } from '../subscribers/excel.js';
import {
  SubscribersService,
  createBody,
  listQuery,
  pppoePassword,
  subscriberView,
  updateBody,
} from '../subscribers/subscribers.js';

/**
 * Reseller app API (Drishyam): the panel's own routes for a reseller, called by the ISP's app server with a
 * `reseller` (or `staff`) key. Each handler is the panel handler's service call; rights and scope come from the
 * panel's view-as derivation for X-Reseller-Id (IntegrationAuth.resellerContext), so a reseller sees its branch
 * only and holds only what its chain allows (level-1-only rights included). X-Actor-Id/-Name name the app user.
 */
const read = {
  auth: 'integration',
  integration: { scope: 'reseller', actor: true, reseller: 'read' },
} as const;
const write = {
  auth: 'integration',
  csrf: false,
  integration: { scope: 'reseller', actor: true, reseller: 'write' },
} as const;
const sensitiveRead = { ...read, integration: { ...read.integration, sensitive: true } } as const;
/** Secrets and files: sensitive and high-impact (the key's high-impact alert). */
const secretRead = {
  ...read,
  integration: { ...read.integration, sensitive: true, highImpact: true },
} as const;
const tags = ['integrations-reseller'];
const passwordBody = z.object({ pppoePassword });
type Id = { id: ObjectId };

@Controller('integrations/reseller')
export class ResellerApiController {
  constructor(
    @Inject(MONGO) private readonly mongo: MongoHandle,
    @Inject(SubscribersService) private readonly subs: SubscribersService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(KycService) private readonly kyc: KycService,
    @Inject(NasService) private readonly nas: NasService,
    @Inject(PlansService) private readonly plans: PlansService,
    @Inject(ResellersService) private readonly resellers: ResellersService,
    @Inject(BrandingService) private readonly branding: BrandingService,
    @Inject(ReportsService) private readonly reports: ReportsService,
    @Inject(SubscriberExcel) private readonly excel: SubscriberExcel,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** The ISP's app settings, read on every call: the owner switches them without a redeploy (integration-setting). */
  private async setting(ctx: AuthContext): Promise<NonNullable<TenantDoc['integration']>> {
    const t = await this.mongo.db
      .collection<TenantDoc>('tenants')
      .findOne({ _id: ctx.tenantId! }, { projection: { integration: 1 } });
    return t?.integration ?? {};
  }

  // ---- customers ----

  @Get('customers')
  @Endpoint({
    ...read,
    access: 'subscriber',
    summary:
      'Find customers in the branch (panel GET /subscribers); one access-log row per customer returned',
    tags,
    permission: 'subscribers.read',
    query: listQuery,
    response: page(subscriberView),
  })
  list(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof listQuery>) {
    return this.subs.list(ctx, q);
  }

  @Get('customers/export')
  @Endpoint({
    ...read,
    summary:
      'Export customers to Excel (panel GET /subscribers/export; level-1 resellers and ISP staff only)',
    tags,
    audit: 'subscriber.export',
    permission: 'subscribers.export',
    query: exportQuery,
  })
  async export(
    @Ctx() ctx: AuthContext,
    @Query() q: z.output<typeof exportQuery>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const file = await this.excel.export(ctx, q);
    attach(reply, `subscribers-${istDay(new Date())}.xlsx`);
    return file;
  }

  @Post('customers')
  @Endpoint({
    ...write,
    summary: 'Create a customer (panel POST /subscribers)',
    tags,
    audit: 'subscriber.create',
    permission: 'subscribers.write',
    body: createBody,
    response: subscriberView,
  })
  create(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof createBody>) {
    return this.subs.create(ctx, b);
  }

  @Get('customers/:id')
  @Endpoint({
    ...read,
    access: 'subscriber',
    summary: 'One customer (panel GET /subscribers/:id)',
    tags,
    permission: 'subscribers.read',
    params: idParams,
    response: subscriberView,
  })
  get(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.get(ctx, p.id);
  }

  @Patch('customers/:id')
  @Endpoint({
    ...write,
    summary: 'Edit a customer (panel PATCH /subscribers/:id)',
    tags,
    audit: 'subscriber.update',
    permission: 'subscribers.write',
    params: idParams,
    body: updateBody,
    response: subscriberView,
  })
  update(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof updateBody>) {
    return this.subs.update(ctx, p.id, b);
  }

  @Post('customers/:id/suspend')
  @HttpCode(200)
  @Endpoint({
    ...write,
    summary: 'Suspend a customer (panel POST /subscribers/:id/suspend)',
    tags,
    audit: 'subscriber.suspend',
    permission: 'subscribers.write',
    params: idParams,
    body: z.object({ reason: z.string().trim().min(1).max(60).optional() }),
    response: subscriberView,
  })
  suspend(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: { reason?: string }) {
    return this.subs.setStatus(ctx, p.id, 'suspended', b.reason);
  }

  @Post('customers/:id/activate')
  @HttpCode(200)
  @Endpoint({
    ...write,
    summary: 'Lift a suspension (panel POST /subscribers/:id/activate)',
    tags,
    audit: 'subscriber.activate',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  activate(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.setStatus(ctx, p.id, 'active');
  }

  @Post('customers/:id/terminate')
  @HttpCode(200)
  @Endpoint({
    ...write,
    summary: 'Terminate a customer (panel POST /subscribers/:id/terminate)',
    tags,
    audit: 'subscriber.terminate',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  terminate(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.setStatus(ctx, p.id, 'terminated');
  }

  @Delete('customers/:id')
  @Endpoint({
    ...write,
    summary: 'Delete a customer (panel DELETE /subscribers/:id; level-1 resellers and ISP staff only)',
    tags,
    audit: 'subscriber.delete',
    permission: 'subscribers.delete',
    params: idParams,
    response: okResponse,
  })
  async remove(@Ctx() ctx: AuthContext, @Param() p: Id) {
    await this.subs.remove(ctx, p.id);
    return { ok: true as const };
  }

  @Post('customers/:id/kick')
  @HttpCode(200)
  @Endpoint({
    ...write,
    summary: 'Disconnect the live session (panel POST /subscribers/:id/kick)',
    tags,
    audit: 'subscriber.kick',
    permission: 'subscribers.kick',
    params: idParams,
    response: okResponse,
  })
  async kick(@Ctx() ctx: AuthContext, @Param() p: Id) {
    await this.subs.kick(ctx, p.id);
    return { ok: true as const };
  }

  @Post('customers/:id/mac-reset')
  @HttpCode(200)
  @Endpoint({
    ...write,
    summary: 'Reset MAC ID (panel POST /subscribers/:id/mac-reset)',
    tags,
    audit: 'subscriber.mac_reset',
    permission: 'subscribers.write',
    params: idParams,
    response: subscriberView,
  })
  resetMac(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.resetMac(ctx, p.id);
  }

  @Get('customers/:id/password')
  @Endpoint({
    ...read,
    access: 'subscriber',
    summary: 'Show the PPPoE password (panel GET /subscribers/:id/password); sensitive: limited and alerted',
    tags,
    audit: 'subscriber.password_reveal',
    permission: 'subscribers.password.reveal',
    params: idParams,
    response: z.object({ pppoePassword: z.string() }),
  })
  password(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.subs.revealPassword(ctx, p.id);
  }

  @Post('customers/:id/password')
  @HttpCode(200)
  @Endpoint({
    ...write,
    summary: 'Set a new PPPoE password (panel PATCH /subscribers/:id with pppoePassword)',
    tags,
    audit: 'subscriber.password_reset',
    permission: 'subscribers.write',
    params: idParams,
    body: passwordBody,
    response: subscriberView,
  })
  setPassword(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof passwordBody>) {
    return this.subs.update(ctx, p.id, { pppoePassword: b.pppoePassword });
  }

  @Get('customers/:id/sessions')
  @Endpoint({
    ...read,
    access: 'subscriber',
    summary: 'Session history (panel GET /subscribers/:id/sessions)',
    tags,
    permission: 'sessions.read',
    params: idParams,
    query: historyQuery,
    response: sessionsPage,
  })
  history(@Ctx() ctx: AuthContext, @Param() p: Id, @Query() q: z.output<typeof historyQuery>) {
    return this.sessions.history(ctx, p.id, q);
  }

  @Get('customers/:id/kyc')
  @Endpoint({
    ...sensitiveRead,
    access: 'subscriber',
    summary:
      'KYC status and documents, no files (panel GET /subscribers/:id/kyc); sensitive: limited and alerted',
    tags,
    permission: 'subscribers.read',
    params: idParams,
    response: kycView,
  })
  async kycGet(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.kyc.view(ctx, await this.kyc.subscriber(ctx, p.id));
  }

  /**
   * Explicit exception (owner decision, Phase C): resellers do not hold kyc.view, so the panel's file route is not
   * theirs; this one opens a file of a customer in the reseller's branch only, behind the per-ISP setting
   * integration.resellerKycFiles (CLI integration-setting --reseller-kyc-files). Audited kyc.view like the panel.
   */
  @Get('customers/:id/kyc/documents/:docId/file')
  @Endpoint({
    ...secretRead,
    access: 'subscriber',
    summary: 'Open one KYC document of a customer in the branch (off when the ISP turns it off); sensitive',
    tags,
    permission: 'subscribers.read',
    params: z.object({ id: objectId, docId: objectId }),
  })
  async kycFile(
    @Ctx() ctx: AuthContext,
    @Param() p: { id: ObjectId; docId: ObjectId },
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    if ((await this.setting(ctx)).resellerKycFiles === false)
      throw forbidden('KYC files are not available to apps for this ISP');
    const s = await this.kyc.subscriber(ctx, p.id);
    const { d, data } = await this.kyc.file(ctx, p.docId);
    if (!d.subscriberId.equals(s._id)) throw notFound('Document');
    await this.audit.record({
      tenantId: d.tenantId,
      actor: actorOf(ctx),
      action: 'kyc.view',
      entity: { type: 'subscriber', id: d.subscriberId.toHexString() },
      after: { documentId: d._id.toHexString(), kind: d.kind },
      req,
    });
    void reply
      .header('content-type', d.mimeType)
      .header('content-disposition', `inline; filename="${d.kind}-${d._id.toHexString()}"`)
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header(
        'content-security-policy',
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      )
      .send(data);
  }

  /** Body: the file itself (image/jpeg, image/png, image/webp or application/pdf), up to 5 MB. */
  @Post('customers/:id/kyc/documents')
  @Endpoint({
    ...write,
    summary: 'Upload one KYC / CAF document (panel POST /subscribers/:id/kyc/documents)',
    tags,
    audit: 'kyc.upload',
    permission: 'kyc.upload',
    params: idParams,
    query: uploadQuery,
    response: docView,
  })
  kycUpload(
    @Ctx() ctx: AuthContext,
    @Param() p: Id,
    @Query() q: z.output<typeof uploadQuery>,
    @Req() req: FastifyRequest,
  ) {
    return this.kyc.staffUpload(ctx, p.id, req.body, q, fileNameOf(req));
  }

  // ---- sessions ----

  @Get('sessions/live')
  @Endpoint({
    ...read,
    summary: 'Customers online now (panel GET /sessions/live)',
    tags,
    permission: 'sessions.read',
    query: liveQuery,
    response: sessionsPage,
  })
  live(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof liveQuery>) {
    return this.sessions.live(ctx, q);
  }

  // ---- routers ----

  @Get('nas')
  @Endpoint({
    ...read,
    summary: 'Routers (panel GET /nas)',
    tags,
    permission: 'nas.read',
    query: nasListQuery,
    response: page(nasView),
  })
  nasList(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof nasListQuery>) {
    return this.nas.list(ctx, q);
  }

  @Post('nas')
  @Endpoint({
    ...write,
    summary: 'Add a router (panel POST /nas)',
    tags,
    audit: 'nas.create',
    permission: 'nas.write',
    body: nasCreateBody,
    response: nasView,
  })
  nasCreate(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof nasCreateBody>) {
    return this.nas.create(ctx, b);
  }

  @Get('nas/:id')
  @Endpoint({
    ...read,
    summary: 'One router (panel GET /nas/:id)',
    tags,
    permission: 'nas.read',
    params: idParams,
    response: nasView,
  })
  nasGet(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.nas.get(ctx, p.id);
  }

  @Patch('nas/:id')
  @Endpoint({
    ...write,
    summary: 'Edit a router (panel PATCH /nas/:id)',
    tags,
    audit: 'nas.update',
    permission: 'nas.write',
    params: idParams,
    body: nasUpdateBody,
    response: nasView,
  })
  nasUpdate(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof nasUpdateBody>) {
    return this.nas.update(ctx, p.id, b);
  }

  @Get('nas/:id/secret')
  @Endpoint({
    ...secretRead,
    access: 'nas',
    summary:
      'Router RADIUS secret and API password (panel GET /nas/:id/secret); off when the ISP turns it off; sensitive',
    tags,
    audit: 'nas.secret_reveal',
    permission: 'nas.write',
    params: idParams,
    response: nasSecretView,
  })
  async nasSecret(@Ctx() ctx: AuthContext, @Param() p: Id) {
    if ((await this.setting(ctx)).resellerNasSecret === false)
      throw forbidden('Router secrets are not available to apps for this ISP');
    return this.nas.revealSecret(ctx, p.id);
  }

  // ---- plans ----

  @Get('plans')
  @Endpoint({
    ...read,
    summary: 'Plans (panel GET /plans)',
    tags,
    permission: 'plans.read',
    query: planListQuery,
    response: page(planView),
  })
  planList(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof planListQuery>) {
    return this.plans.list(ctx, q);
  }

  // ---- resellers (tree, sub-resellers, branding) ----

  @Get('resellers')
  @Endpoint({
    ...read,
    summary: 'The reseller and its branch (panel GET /resellers)',
    tags,
    permission: 'resellers.read',
    query: resellerListQuery,
    response: page(resellerView),
  })
  resellerList(@Ctx() ctx: AuthContext, @Query() q: z.output<typeof resellerListQuery>) {
    return this.resellers.list(ctx, q);
  }

  @Post('resellers')
  @Endpoint({
    ...write,
    summary: 'Add a sub-reseller (panel POST /resellers)',
    tags,
    audit: 'reseller.create',
    permission: 'resellers.write',
    body: resellerCreateBody,
    response: createdView,
  })
  resellerCreate(@Ctx() ctx: AuthContext, @Body() b: z.output<typeof resellerCreateBody>) {
    return this.resellers.create(ctx, b);
  }

  @Get('resellers/:id')
  @Endpoint({
    ...read,
    summary: 'One reseller with counts (panel GET /resellers/:id)',
    tags,
    permission: 'resellers.read',
    params: idParams,
    response: detailView,
  })
  resellerGet(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.resellers.get(ctx, p.id);
  }

  @Patch('resellers/:id')
  @Endpoint({
    ...write,
    summary: 'Edit a sub-reseller (panel PATCH /resellers/:id)',
    tags,
    audit: 'reseller.update',
    permission: 'resellers.write',
    params: idParams,
    body: resellerUpdateBody,
    response: detailView,
  })
  resellerUpdate(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof resellerUpdateBody>) {
    return this.resellers.update(ctx, p.id, b);
  }

  @Get('resellers/:id/branding')
  @Endpoint({
    ...read,
    summary: 'Name and logo of a reseller (panel GET /resellers/:id/branding)',
    tags,
    permission: 'resellers.read',
    params: idParams,
    response: ownView,
  })
  brandingGet(@Ctx() ctx: AuthContext, @Param() p: Id) {
    return this.branding.get(ctx, p.id);
  }

  @Put('resellers/:id/branding')
  @Endpoint({
    ...write,
    summary: 'Set the name shown for a reseller (panel PUT /resellers/:id/branding)',
    tags,
    audit: 'reseller.branding',
    permission: 'branding.manage',
    params: idParams,
    body: nameBody,
    response: ownView,
  })
  brandingSet(@Ctx() ctx: AuthContext, @Param() p: Id, @Body() b: z.output<typeof nameBody>) {
    return this.branding.setName(ctx, p.id, b.name);
  }

  // ---- reports ----

  @Get('reports/:name')
  @Endpoint({
    ...read,
    summary: 'A report for a date range, for the branch (panel GET /reports/:name)',
    tags,
    permission: 'reports.view',
    params: nameParams,
    query: rangeQuery,
    response: reportView,
  })
  report(
    @Ctx() ctx: AuthContext,
    @Param() p: z.output<typeof nameParams>,
    @Query() q: z.output<typeof rangeQuery>,
  ) {
    return this.reports.build(ctx, p.name, q);
  }

  @Get('reports/:name/download')
  @Endpoint({
    ...read,
    summary: 'The same report as Excel or PDF (panel GET /reports/:name/download)',
    tags,
    audit: 'report.export',
    permission: 'reports.view',
    params: nameParams,
    query: downloadQuery,
  })
  async reportDownload(
    @Ctx() ctx: AuthContext,
    @Param() p: z.output<typeof nameParams>,
    @Query() q: z.output<typeof downloadQuery>,
    @Res() reply: FastifyReply,
  ) {
    await this.reports.send(ctx, p.name, q, reply);
  }
}

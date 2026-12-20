# Per-router public and private IP pools (design note)

Status: **for review; nothing built.** Every RouterOS behaviour below that was not run in a lab is marked
**UNVERIFIED**; every lab step is **NOT RUN** (no lab host given). Addresses in examples are documentation
ranges (RFC 5737 `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) and CGNAT `100.64.0.0/10`.

## Problem

A plan names one pool (`plans.ipPool`, sent as `Framed-Pool`), so every router must carry a pool with that exact
name. An ISP with several routers wants "private for this plan, public for that one" and each router to hand out
addresses from **its own** blocks. Public fixed addresses are typed by hand today, with no check that they fall in a
block routed to the router the customer logs in through.

## Today (main, c851e8e)

- `ip_pools` (migration 025, `apps/api/src/network/ip-pools.ts`): pools per router (`nasId`), `tag` private|public,
  `status`, `provisioning`, `allIps`; pushed to RouterOS `/ip pool` (comment `isp-radius pool`) or pasted by hand.
  Overlap and name checks are **per router only** (`assertFree`). Live usage `inUse` comes from RADIUS sessions.
- `plans.ipPool`: one free-text pool name. `radius_reply` (`radius/sql/100_functions.sql`) sends
  `Framed-IP-Address` when the subscriber has `static_ip`, else `Framed-Pool` from the plan, **never for Hotspot**.
- `subscribers.network.staticIp`: free text, unique per ISP (index `tenantId + network.staticIp`).
- Router setup check warns when a plan's pool name is missing on the router (`router-setup.ts`).
- Plan edits reach online users by CoA (rate) or Disconnect (`apps/workers/src/coa.ts`).

## 1. Plan address type

New optional plan field `addressType`:

| value | RADIUS reply |
|---|---|
| `private_dynamic` | `Framed-Pool` = the login router's default **private** pool |
| `public_dynamic` | `Framed-Pool` = the login router's default **public** pool |
| `public_fixed` | `Framed-IP-Address` = the subscriber's assigned address (section 3) |
| absent (legacy) | today's behaviour: `ipPool` name if set, else nothing (router's PPP profile pool) |

`addressType` and `ipPool` are mutually exclusive (400 if both). Existing plans keep `ipPool` and no type, so
their RADIUS replies do not change. A subscriber's hand-typed `staticIp` still wins over any plan type (as today).

## 2. Per-router defaults and how RADIUS resolves the pool

- `ip_pools` gains `default: boolean` and `use: 'dynamic' | 'fixed'` (absent = dynamic). At most one
  `default: true` per (`tenantId`, `nasId`, `tag`), enforced by a partial unique index; setting a new default clears
  the old one in one transaction. More pools per tag are allowed (legacy `ipPool` plans can still name them).
  Only `active`, `provisioning`, `use: dynamic` pools can be default.
- PostgreSQL gets the resolved defaults, synced by the RADIUS sync worker through the outbox (new kind `ip_pool`):
  `nas_pools (nas_id, tag, name)`, one row per default; `plans.addr_type`; `subscribers.fixed_nas_id`.
- `radius_check` (it already owns reject reasons) resolves before Accept, from `p_nas` = the packet's NAS row:
  - type private/public dynamic, row found → nothing to reject; `radius_reply` sends `Framed-Pool`.
  - **no default pool of that tag on the router → Access-Reject**, `Reply-Message` and logged reason
    `No private address pool on this router` / `No public address pool on this router`
    (auth log shows it like every other reason). Recommended over silently falling back to the PPP profile pool,
    which would hand a public-plan customer a private address. (Open question 1.)
  - `public_fixed` with no assigned address → reject `No fixed IP assigned`; assigned on another router →
    reject `Fixed IP belongs to router <name>` (a public block is routed to one router). (Open question 2.)
- `radius_reply` uses the same lookup (one join on `nas_pools` by `nasname`), so check and reply cannot disagree
  except across a sync between the two queries, where the worst case is Accept without a pool (router default).

## 3. public_fixed: IPAM in the panel

- Fixed addresses come only from pools with `use: 'fixed'`, `tag: 'public'`. Those pools are **never pushed** to
  RouterOS `/ip pool` (a fixed address needs a route, not a pool), so no fixed address can appear in a dynamic
  range pushed to the router. An ISP that wants to split one block makes two non-overlapping pools (one dynamic,
  one fixed); overlap is refused (section 5). (Open question 3: carve fixed addresses out of a dynamic pool instead.)
- Assignment is stored on the subscriber, reusing what exists: `network.staticIp` (the address; the existing unique
  index is the concurrency guard, unique per ISP) plus new `network.fixedPoolId` and `network.fixedNasId`.
- **Next free:** walk the pool from the first usable address, skip addresses already in
  `network.staticIp` for the ISP, try `updateOne` with the candidate; on duplicate-key error, take the next
  candidate (bounded, e.g. 20 tries, then 409 `Pool is busy, try again`). **Chosen address:** same write,
  checked to lie inside one of the router's fixed pools; duplicate → 409 `Already given to <customer no>`.
- **Released** (fields unset in the same write as the change) when: the plan changes to a non-fixed type, the
  subscriber is deleted, or moved to another reseller/router; a pool with assigned addresses cannot be deleted or
  shrunk below them (409 listing the count).
- Hand-typed static IPs that fall inside a **dynamic** pool are refused from now on (they would collide with the
  router's own hand-out); existing ones are listed in a report, not changed.

## 4. Hotspot (feature flag per router)

- New `nas.hotspotAddressing: boolean`, default **false**. False = today: no `Framed-Pool` / `Framed-IP-Address`
  for Hotspot logins. True = Hotspot logins on that router get the same resolution as PPPoE.
- What RouterOS does with them (**UNVERIFIED** for v6 and v7, from memory of MikroTik docs): a Hotspot client
  keeps its **DHCP** address; RouterOS maps it by **one-to-one NAT** to the RADIUS `Framed-IP-Address`, or to an
  address taken from the `Framed-Pool` pool (same role as the Hotspot server profile's `address-pool`). The DHCP
  lease is not changed. If this holds, public addresses on Hotspot work through NAT, and the NAT logs
  (compliance) must record the public address, not the DHCP one.
- **Lab test plan (NOT RUN; needs a lab host from you)**, on one RouterOS 6.49.x and one 7.x CHR:
  1. Hotspot on a bridge with a DHCP server (`10.10.0.0/24`), RADIUS on, flag on for that router.
  2. User A on a `public_dynamic` plan, router default public pool `203.0.113.32/28`; user B `public_fixed`
     `203.0.113.10`; user C `private_dynamic` pool `100.64.10.0/24`.
  3. Log in each; record `/ip hotspot active print detail` (to-address), `/ip hotspot host print`,
     `/ip dhcp-server lease print`, and a WAN capture of the client's source address.
  4. Expected: lease unchanged; to-address and WAN source = the RADIUS address; with the flag off, no to-address.
  5. Repeat with the pool missing on the router: record what RouterOS does (refuse, or ignore the attribute).

## 5. Validation

- **Overlap refused ISP-wide** (all routers, both tags), not only per router: `assertFree` queries by
  `tenantId`. Existing overlaps across routers are listed after the migration and block edits to those pools until
  fixed; nothing is deleted. (Open question 4: private pools reused on every router behind their own NAT are
  common; allow overlap for `private`?)
- **Pool present on the router:** when a pool is made default, or a legacy plan saves an `ipPool`, the API reads
  `/ip/pool/print ?name=` on every reachable router with API access (existing `RouterLiveService`). Missing on a
  reachable router → 409 naming the routers; unreachable / manual routers → saved, with the warning
  `Not checked on N routers`. The router setup check keeps its warning, extended to default pools.
- **90% usage alert:** `inUse / total` per pool (dynamic: live sessions, existing count; fixed: assigned
  addresses). At ≥ 90% the pool row turns amber and an alert `pool_usage` joins the insights alerts
  (`apps/api/src/reports/insights-calc.ts`). No paging/e-mail in this phase.

## 6. Migration, API, panel, tests, CoA

- **Mongo migration 036:** validator patch on `ip_pools` (`default`, `use`), partial unique index
  `{tenantId, nasId, tag}` where `default: true`; `plans.addressType` enum; `subscribers.network.fixedPoolId/fixedNasId`;
  outbox kind `ip_pool`. Marks a pool default only where it is the **only** active provisioning pool of its tag on
  its router; otherwise none (the panel asks). No plan gets a type.
- **PostgreSQL `013_ip_addressing.sql`:** `nas_pools`, `plans.addr_type`, `subscribers.fixed_nas_id`,
  `nas.hotspot_addressing`; grants (FreeRADIUS role SELECT on `nas_pools`). `radius_check` / `radius_reply` updated.
- **API / OpenAPI:** plan create/update/view `addressType`; pool create/update/view `default`, `use`, usage %;
  `POST /subscribers/{id}/fixed-ip` (`{ nasId, address? }`, next free when no address) and
  `DELETE /subscribers/{id}/fixed-ip`; `GET /nas/{id}/fixed-ips/free?limit=`; NAS `hotspotAddressing`.
  `pnpm --filter @isp/web gen:api`. Plans Excel import/export gets an `address_type` column (legacy `ip_pool` kept).
- **Reseller API mirror:** the new subscriber and pool endpoints added to `MIRRORS` (`reseller-mirror.ts`), same
  ownership checks as the panel; `hotspotAddressing` stays ISP-only.
- **Panel:** router page pools table: Default star per tag, Use (dynamic/fixed), usage bar (amber ≥ 90%), Hotspot
  addressing switch. Plan form: Address type select (private / public / public fixed / pool by name).
  Subscriber page: Fixed IP card (router, Next free or choose, Release). Routers list: badge when a router has
  no default pool for a tag that a plan in use needs.
- **CoA:** MikroTik cannot change a live session's address by CoA (**UNVERIFIED**, consistent with RouterOS
  CoA docs listing rate/address-list/timeout only), so:
  - plan's `addressType` (or legacy `ipPool`) changed → Disconnect-Request for that plan's online sessions
    (same worker path as today's plan edit; rate-only edits stay CoA);
  - fixed IP assigned, changed or released → Disconnect that subscriber;
  - router default pool changed → **no automatic kick**; new logins use the new pool; the panel offers
    "Reconnect N users on this router" (open question 5).
- **Tests:**
  - SQL e2e (`radius/tests/e2e.sh`): private/public dynamic picks the login router's default (two NAS, two pools);
    no default → reject with the reason; legacy plan unchanged; public_fixed on its router → `Framed-IP-Address`,
    on another router → reject; Hotspot flag off → no pool, flag on → pool.
  - Mongo integration: one default per tag (index + concurrent set); next-free under 20 parallel assigns gives 20
    distinct addresses; chosen duplicate → 409; release on plan change / delete / move; fixed pool never in the
    push script; ISP-wide overlap refused; migration 036 after 035 (defaults only where unambiguous).
  - Worker: `nas_pools` sync on default change; Disconnect sent on type change, CoA only on rate change.
  - Unit: usage threshold, address walk (`allIps` on/off, /31, /32).
  - Lab: section 4 plan, plus PPPoE on v6/v7 with `Framed-Pool` from a non-default pool. **NOT RUN.**

## Open questions

1. No default pool on the login router: reject (recommended) or fall back to the router's PPP profile pool for
   `private_dynamic` only?
2. A `public_fixed` customer logging in through another router: reject (recommended), or send the address anyway?
3. Fixed addresses from dedicated fixed pools (recommended), or carved out of a dynamic pool's pushed ranges
   (the router's range list then fragments with every assignment; RouterOS limit on ranges is UNVERIFIED)?
4. ISP-wide overlap: for both tags, or public only (private blocks reused behind each router's NAT)?
5. Router default changed: reconnect affected users automatically, or only on request (recommended)?
6. Who may set defaults and assign fixed IPs: ISP staff only, or resellers on their own routers too?
7. Hotspot one-to-one NAT and compliance: should NAT logs store both the DHCP and the public address?

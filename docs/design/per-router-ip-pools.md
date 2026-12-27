# Per-router public and private IP pools (design note)

Status: **reviewed; decisions recorded below.** Built in three draft PRs: (a) plan address type, per-router defaults,
RADIUS resolution, overlap rules; (b) fixed public IPs; (c) Hotspot behind the per-router switch (off) and logging.
Every RouterOS behaviour below that was not run in a lab is marked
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
- PostgreSQL gets the resolved defaults as two columns on the router's row, `nas.private_pool` / `nas.public_pool`,
  written by the existing router sync (a default change queues the router); `plans.addr_type`;
  `subscribers.fixed_nas_id` (part b). (Built this way instead of a separate `nas_pools` table: no new outbox kind.)
- `radius_check` (it already owns reject reasons) resolves before Accept, from `p_nas` = the packet's NAS row:
  - type private/public dynamic, row found → nothing to reject; `radius_reply` sends `Framed-Pool`.
  - **no default pool on the router** (decision 1):
    - `private_dynamic` → Accept with **no** `Framed-Pool`; the router's own PPP profile pool decides, as today;
    - `public_dynamic` → **Access-Reject**, reason `No public address pool on this router` (auth log shows it like
      every other reason), so a public-plan customer never gets a private address.
  - `public_fixed` with no assigned address → reject `No fixed IP assigned`; assigned on another router →
    reject `Fixed IP belongs to router <name>` (decision 2; a public block is routed to one router).
- `radius_reply` uses the same lookup (the `nas` row it already joins by `nasname`), so check and reply cannot disagree
  except across a sync between the two queries, where the worst case is Accept without a pool (router default).

## 3. public_fixed: IPAM in the panel

- Fixed addresses come only from pools with `use: 'fixed'`, `tag: 'public'`. Those pools are **never pushed** to
  RouterOS `/ip pool` (a fixed address needs a route, not a pool), so no fixed address can appear in a dynamic
  range pushed to the router. An ISP that wants to split one block makes two non-overlapping pools (one dynamic,
  one fixed); overlap is refused (section 5). Fixed addresses come **only** from fixed pools (decision 3).
- Assignment is stored on the subscriber, reusing what exists: `network.staticIp` (the address; the existing unique
  index is the concurrency guard, unique per ISP) plus new `network.fixedPoolId` and `network.fixedNasId`.
- **Next free:** walk the pool from the first usable address, skip addresses already in
  `network.staticIp` for the ISP, try `updateOne` with the candidate; on duplicate-key error, take the next
  candidate (bounded, e.g. 20 tries, then 409 `Pool is busy, try again`). **Chosen address:** same write,
  checked to lie inside one of the router's fixed pools; duplicate → 409 `Already given to <customer no>`.
- **Released** (fields unset in the same write as the change) when: the plan changes to a non-fixed type, the
  subscriber is deleted, or moved to another reseller/router; a pool with assigned addresses cannot be deleted or
  shrunk below them (409 listing the count).
- Hand-typed static IPs that fall inside a **dynamic** public pool are refused from now on (they would collide with the
  router's own hand-out); existing ones are listed in a report, not changed.
- A free address of a **fixed** pool may be an ordinary static IP on any other plan (2026-12-28): the subscriber form
  lists them for the router of the last login. Free = not given to a customer, not in a live session, not an address a
  router uses. It has no `fixedPoolId`, so it stays at renewals and plan changes until staff clears it. Only whoever
  manages the pool's router may use one. Public fixed plans keep using the Fixed IP card.

## 4. Hotspot (feature flag per router)

- New `nas.hotspotAddressing: boolean`, default **false**. False = today: no `Framed-Pool` / `Framed-IP-Address`
  for Hotspot logins. True = Hotspot logins on that router get the same resolution as PPPoE.
- What RouterOS does with them (**UNVERIFIED** for v6 and v7, from memory of MikroTik docs): a Hotspot client
  keeps its **DHCP** address; RouterOS maps it by **one-to-one NAT** to the RADIUS `Framed-IP-Address`, or to an
  address taken from the `Framed-Pool` pool (same role as the Hotspot server profile's `address-pool`). The DHCP
  lease is not changed. If this holds, public addresses on Hotspot work through NAT.
- **Logging (decision 7):** a Hotspot session record keeps **both** addresses: the DHCP (client) address and the
  assigned (NAT) address. Both appear in the session export and are searchable in the NAT lookup.
- The switch stays **off** everywhere until the lab run below has passed.
- **Lab test plan (NOT RUN; needs a lab host from you)**, on one RouterOS 6.49.x and one 7.x CHR:
  1. Hotspot on a bridge with a DHCP server (`10.10.0.0/24`), RADIUS on, flag on for that router.
  2. User A on a `public_dynamic` plan, router default public pool `203.0.113.32/28`; user B `public_fixed`
     `203.0.113.10`; user C `private_dynamic` pool `100.64.10.0/24`.
  3. Log in each; record `/ip hotspot active print detail` (to-address), `/ip hotspot host print`,
     `/ip dhcp-server lease print`, and a WAN capture of the client's source address.
  4. Expected: lease unchanged; to-address and WAN source = the RADIUS address; with the flag off, no to-address.
  5. Repeat with the pool missing on the router: record what RouterOS does (refuse, or ignore the attribute).

## 5. Validation

- **Overlap (decision 4):** a **public** pool may not overlap any public pool on any router of the ISP; a
  **private** pool may not overlap a pool on the **same** router (private blocks may be reused behind each
  router's NAT). A public pool also may not overlap a private pool on the same router. Existing public overlaps
  across routers are not changed; editing one of those pools is refused until the overlap is fixed.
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
- **PostgreSQL `013_ip_address_types.sql`:** `nas.private_pool` / `nas.public_pool`, `plans.addr_type` (part a);
  `subscribers.fixed_nas_id`, `nas.hotspot_addressing` in later parts. No new grants (existing tables).
  `radius_check` / `radius_reply` updated.
- **API / OpenAPI:** plan create/update/view `addressType`; pool create/update/view `default`, `use`, usage %;
  `POST /subscribers/{id}/fixed-ip` (`{ nasId, address? }`, next free when no address) and
  `DELETE /subscribers/{id}/fixed-ip`; `GET /nas/{id}/fixed-ips/free?limit=`; NAS `hotspotAddressing`.
  `pnpm --filter @isp/web gen:api`. Plans Excel import/export gets an `address_type` column (legacy `ip_pool` kept).
- **Permissions (decision 6):** ISP staff and resellers on their own routers. Setting a default pool (and the
  Reconnect button) needs `nas.write`; assigning or releasing a fixed IP needs `subscribers.write`. Both are
  scope-checked (the router / subscriber must be in the caller's reseller tree) and audited.
- **Reseller API mirror:** the new subscriber and pool endpoints added to `MIRRORS` (`reseller-mirror.ts`), same
  permission and scope checks as the panel; `hotspotAddressing` stays ISP-only.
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
    "Reconnect N users on this router" button (decision 5).
- **Tests:**
  - SQL e2e (`radius/tests/e2e.sh`): private/public dynamic picks the login router's default (two NAS, two pools);
    no default → reject with the reason; legacy plan unchanged; public_fixed on its router → `Framed-IP-Address`,
    on another router → reject; Hotspot flag off → no pool, flag on → pool.
  - Mongo integration: one default per tag (index + concurrent set); next-free under 20 parallel assigns gives 20
    distinct addresses; chosen duplicate → 409; release on plan change / delete / move; fixed pool never in the
    push script; ISP-wide overlap refused; migration 036 after 035 (defaults only where unambiguous).
  - Worker: router row's default pool columns synced on default change; Disconnect sent on type change, CoA only on rate change.
  - Unit: usage threshold, address walk (`allIps` on/off, /31, /32).
  - Lab: section 4 plan, plus PPPoE on v6/v7 with `Framed-Pool` from a non-default pool. **NOT RUN.**

## Decisions (review of 2026-12-20)

1. No default pool on the router: `private_dynamic` → no `Framed-Pool` (router's PPP profile pool, as today);
   `public_dynamic` → reject `No public address pool on this router`.
2. Fixed-IP subscriber through another router → reject with a clear reason.
3. Fixed addresses only from dedicated fixed pools (a free one may also be an ordinary static IP, section 3).
4. Overlap: public pools refused across the whole ISP; private pools refused only within the same router.
5. Router default change: reconnect only through the Reconnect button.
6. ISP staff and resellers on their own routers; defaults need `nas.write`, fixed IPs `subscribers.write`;
   scope-checked, audited, mirrored in the reseller API.
7. Hotspot: session records keep both the DHCP and the assigned address; both in the session export and NAT lookup.

Plans that name a pool (`ipPool`, no type) must reply exactly as today; a test pins it. Hotspot addressing and the
CoA address-change behaviour stay **UNVERIFIED**, and the Hotspot switch stays off, until a lab run.

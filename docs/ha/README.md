# High availability (two-server failover)

Copies of the project docs dated 6 Dec 2026. The project copies (`claude/ha-*-2026-12-06.md`) are the working
versions; refresh these when they change.

| File | What |
|---|---|
| `prd.md` | Requirements: goal, users, success measures, FR-1.x … FR-5.x |
| `trd.md` | Design: current state, target architecture, each part, failure behaviour, ports, alerts |
| `backend-schema.md` | Database, Mongo and configuration changes per part |
| `implementation-plan.md` | Parts 1–5 with tasks, owners, acceptance and rollback |

Part 1 operator steps: `docs/runbooks/standby.md`.

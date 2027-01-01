---
generated: true
engine_version: 2.2.0
evidence_fingerprint: sha256:97c7e00becc726070562d16dad5d841697f6b1faad6da1a8a1ad9356cf5a5052
confidence: verified
---

<!-- docgen:generated -->

<!-- Do not edit by hand. Regenerate with `docgen extract`; changes here will be lost. -->

# API endpoints

Read from `chi`, `express`, `nestjs`. Every row links to the code it came from.

## Endpoints (7)

### bookings

| Workspace | Application | Method | Path | Middleware | Request | Source |
| --- | --- | --- | --- | --- | --- | --- |
| `repo root` | `express · bench/ai/cases/bookings/src/app.ts#app` | `DELETE` | `/bookings/:id` | `requireManager` | — | [bench/ai/cases/bookings/src/app.ts:34](../../bench/ai/cases/bookings/src/app.ts#L34) |
| `repo root` | `express · bench/ai/cases/bookings/src/app.ts#app` | `POST` | `/bookings` | `requireMember` | — | [bench/ai/cases/bookings/src/app.ts:9](../../bench/ai/cases/bookings/src/app.ts#L9) |
| `repo root` | `express · bench/ai/cases/bookings/src/app.ts#app` | `POST` | `/bookings/:id/cancel` | `requireMember` | — | [bench/ai/cases/bookings/src/app.ts:25](../../bench/ai/cases/bookings/src/app.ts#L25) |
| `repo root` | `express · bench/ai/cases/bookings/src/app.ts#app` | `POST` | `/bookings/:id/confirm` | `requireMember` | — | [bench/ai/cases/bookings/src/app.ts:16](../../bench/ai/cases/bookings/src/app.ts#L16) |

### loans

| Workspace | Application | Method | Path | Middleware | Request | Source |
| --- | --- | --- | --- | --- | --- | --- |
| `repo root` | `go · .` | `POST` | `/loans` | — | [`request`](#shape-go-request) | [bench/ai/cases/loans/main.go:38](../../bench/ai/cases/loans/main.go#L38) |
| `repo root` | `go · .` | `POST` | `/loans/renew` | — | [`request`](#shape-go-request) | [bench/ai/cases/loans/main.go:56](../../bench/ai/cases/loans/main.go#L56) |
| `repo root` | `go · .` | `POST` | `/loans/return` | — | [`request`](#shape-go-request) | [bench/ai/cases/loans/main.go:69](../../bench/ai/cases/loans/main.go#L69) |

## Request and response shapes (1)

Each shape an endpoint accepts or returns whose declaration was read, listed once. Required means the field must be
present; nullable means it may be `null`; list means an array. Types are as written in the source.

### `request`

<a id="shape-go-request"></a>

Kind `go` · [bench/ai/cases/loans/main.go:19](../../bench/ai/cases/loans/main.go#L19)

| Field | Type | Required | Nullable | List |
| --- | --- | --- | --- | --- |
| `openLoans` | `int` | optional | — | — |
| `staff` | `bool` | optional | — | — |
| `renewals` | `int` | optional | — | — |
| `reserved` | `bool` | optional | — | — |
| `daysOverdue` | `int` | optional | — | — |


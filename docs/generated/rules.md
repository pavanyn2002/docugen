---
generated: true
engine_version: 2.1.0
evidence_fingerprint: sha256:5cf5018cbb8702acf3611b140b5d3fb4f3ca647e05d6529cd806f76250a61ad5
confidence: verified
---

<!-- docgen:generated -->

<!-- Do not edit by hand. Regenerate with `docgen extract`; changes here will be lost. -->

# Decision rules

> [!NOTE]
> What each handler, and the functions it calls, decides, in the order the code decides it. Read from the code
> without a model. A rule that returns, responds or raises ends the function, so a later rule applies only when no earlier one did.
> A condition too involved to put into words is shown as code. These are the rules the code applies; whether they are the intended ones is for a reader to say.
> Middleware, database constraints and code in other services are not covered here.

7 entry point(s) make decisions, using 17 function(s). 0 make none that could be read.

## By entry point

- `DELETE /bookings/:id`: `app.delete("/bookings/:id"`, `requireManager`, `EvidenceReader.status`, `FileReader.type`, `EvidenceReader.statusOf`, `PythonWorld.resolve`, `PythonWorld.returnValues`
- `POST /bookings`: `app.post("/bookings"`, `requireMember`, `FileReader.body`, `EvidenceReader.status`, `FileReader.type`, `expr`, `EvidenceReader.statusOf`, `PythonWorld.resolve`, `PythonWorld.returnValues`
- `POST /bookings/:id/cancel`: `app.post("/bookings/:id/cancel"`, `requireMember`, `EvidenceReader.status`, `FileReader.type`, `EvidenceReader.statusOf`, `PythonWorld.resolve`, `PythonWorld.returnValues`
- `POST /bookings/:id/confirm`: `app.post("/bookings/:id/confirm"`, `requireMember`, `EvidenceReader.status`, `FileReader.type`, `EvidenceReader.statusOf`, `PythonWorld.resolve`, `PythonWorld.returnValues`
- `POST /loans`: `borrow`
- `POST /loans/renew`: `renew`
- `POST /loans/return`: `giveBack`, `fine`

## Rules

### `app.delete("/bookings/:id"`

[bench/ai/cases/bookings/src/app.ts:36](../../bench/ai/cases/bookings/src/app.ts#L36) · used by `DELETE /bookings/:id`

1. When `booking` does not hold: responds with 404 (“No such booking”). [L36](../../bench/ai/cases/bookings/src/app.ts#L36)

### `app.post("/bookings"`

[bench/ai/cases/bookings/src/app.ts:11](../../bench/ai/cases/bookings/src/app.ts#L11) · used by `POST /bookings`

1. When `guests` is less than 1, or `guests` is more than `MAX_GUESTS` (8): responds with 422 (“Invalid party size”). `guests` equal to 1; `guests` equal to 8 does not meet this condition. [L11](../../bench/ai/cases/bookings/src/app.ts#L11)

### `app.post("/bookings/:id/cancel"`

[bench/ai/cases/bookings/src/app.ts:27](../../bench/ai/cases/bookings/src/app.ts#L27) · used by `POST /bookings/:id/cancel`

1. When `booking` does not hold: responds with 404 (“No such booking”). [L27](../../bench/ai/cases/bookings/src/app.ts#L27)

### `app.post("/bookings/:id/confirm"`

[bench/ai/cases/bookings/src/app.ts:18](../../bench/ai/cases/bookings/src/app.ts#L18) · used by `POST /bookings/:id/confirm`

1. When `booking` does not hold: responds with 404 (“No such booking”). [L18](../../bench/ai/cases/bookings/src/app.ts#L18)
2. When `booking.status` is not "held": responds with 409 (“Not on hold”). [L19](../../bench/ai/cases/bookings/src/app.ts#L19)
3. When `Date.now()` is more than `booking.heldUntil`: responds with 410 (“Hold expired”). [L20](../../bench/ai/cases/bookings/src/app.ts#L20)

### `requireManager`

[bench/ai/cases/bookings/src/auth.ts:9](../../bench/ai/cases/bookings/src/auth.ts#L9) · used by `DELETE /bookings/:id`

1. When `req.headers["x-role"]` is not "manager": responds with 403 (“Managers only”). [L9](../../bench/ai/cases/bookings/src/auth.ts#L9)

### `requireMember`

[bench/ai/cases/bookings/src/auth.ts:4](../../bench/ai/cases/bookings/src/auth.ts#L4) · used by `POST /bookings`, `POST /bookings/:id/cancel`, `POST /bookings/:id/confirm`

1. When `req.headers.authorization` does not hold: responds with 401 (“Sign in first”). [L4](../../bench/ai/cases/bookings/src/auth.ts#L4)

### `borrow`

[bench/ai/cases/loans/main.go:41](../../bench/ai/cases/loans/main.go#L41) · used by `POST /loans`

1. When `err := json.NewDecoder(r.Body).Decode(& body) err != nil` holds: responds with 400 (“bad request”). [L41](../../bench/ai/cases/loans/main.go#L41)
2. When `body.Staff` does not hold and `body.OpenLoans` is at least `maxOpenLoans` (3): responds with 409 (“too many open loans”). [L45](../../bench/ai/cases/loans/main.go#L45)

### `fine`

[bench/ai/cases/loans/main.go:29](../../bench/ai/cases/loans/main.go#L29) · used by `POST /loans/return`

1. When `daysOverdue` is at most 0: returns 0. [L29](../../bench/ai/cases/loans/main.go#L29)
2. When `total` is more than `maxFine` (1000): returns `maxFine` (1000). `total` equal to 1000 does not meet this condition. [L33](../../bench/ai/cases/loans/main.go#L33)
3. Otherwise returns `total`. [L35](../../bench/ai/cases/loans/main.go#L35)

### `giveBack`

[bench/ai/cases/loans/main.go:72](../../bench/ai/cases/loans/main.go#L72) · used by `POST /loans/return`

1. When `err := json.NewDecoder(r.Body).Decode(& body) err != nil` holds: responds with 400 (“bad request”). [L72](../../bench/ai/cases/loans/main.go#L72)

### `renew`

[bench/ai/cases/loans/main.go:59](../../bench/ai/cases/loans/main.go#L59) · used by `POST /loans/renew`

1. When `err := json.NewDecoder(r.Body).Decode(& body) err != nil` holds: responds with 400 (“bad request”). [L59](../../bench/ai/cases/loans/main.go#L59)
2. When `body.Reserved` holds, or `body.Renewals` is at least `renewalLimit` (2): responds with 409 (“cannot renew”). [L63](../../bench/ai/cases/loans/main.go#L63)

### `FileReader.body`

[packages/docgen/src/extract/endpoints/aspnet-syntax.ts:216](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L216) · used by `POST /bookings`

1. When `node.type` is "arrow_expression_clause": returns `{ kind: "expr", expr: inner === undefined? OTHER: expr(inner) }`. [L216](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L216)
2. Otherwise returns `{ kind: "block", statements: this.statements(node) }`. [L218](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L218)

### `FileReader.type`

[packages/docgen/src/extract/endpoints/aspnet-syntax.ts:114](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L114) · used by `DELETE /bookings/:id`, `POST /bookings`, `POST /bookings/:id/cancel`, `POST /bookings/:id/confirm`

1. When `name` is `undefined`: stops, returning nothing. [L114](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L114)

### `expr`

[packages/docgen/src/extract/endpoints/aspnet-syntax.ts:331](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L331) · used by `POST /bookings`

1. When `node.type` is "string_literal": returns `{ k: "str", value: stringContent(node) }`. [L331](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L331)
2. When `node.type` is "verbatim_string_literal": returns `{ k: "str", value: node.text.replace(/^@"|"$/g, "").replace(/""/g, "\"") }`. [L333](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L333)
3. When `node.type` is "raw_string_literal": returns `{ k: "str", value: rawContent(node) }`. [L335](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L335)
4. When `node.type` is "interpolated_string_expression": returns `interpolation(node)`. [L337](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L337)
5. When `node.type` is "identifier": returns `{ k: "name", path: [node.text.replace(/^@/, "")] }`. [L339](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L339)
6. When `node.type` is "member_access_expression": returns `memberAccess(node)`. [L342](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L342)
7. When `node.type` is "invocation_expression": returns `invocation(node)`. [L344](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L344)
8. When `node.type` is "typeof_expression": returns `{ k: "typeof", type: compactType(field(node, "type")) }`. [L346](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L346)
9. When `node.type` is "binary_expression", and when `left` is `undefined`, or `right` is `undefined`: returns `OTHER`. [L351](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L351)
10. When `node.type` is "binary_expression": returns `{ k: "binary", op, left: expr(left), right: expr(right) }`. [L352](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L352)
11. When `node.type` is "checked_expression", and when `inner` is `undefined`: returns `OTHER`. [L358](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L358)
12. When `node.type` is "checked_expression", and when `inner` is not `undefined`: returns `expr(inner)`. [L358](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L358)
13. When `node.type` is "postfix_unary_expression", and when `inner` is not `undefined` and `node.text.endsWith("!")` holds: returns `expr(inner)`. [L362](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L362)
14. When `node.type` is "postfix_unary_expression", and when `inner` is `undefined`, or `node.text.endsWith("!")` does not hold: returns `other(node)`. [L362](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L362)
15. When `node.type` is "cast_expression", and when `value` is `undefined`: returns `OTHER`. [L366](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L366)
16. When `node.type` is "cast_expression", and when `value` is not `undefined`: returns `{ k: "cast", type: compactType(field(node, "type")), value: expr(value) }`. [L366](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L366)
17. When `node.type` is "anonymous_method_expression": returns `lambda(node)`. [L370](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L370)
18. When `node.type` is "implicit_object_creation_expression": returns `{ k: "new", type: compactType(field(node, "type")), args: argumentsOf(field(node, "arguments") ?? namedChildren(node).find((child) => child.type === "argumen…`. [L374](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L374)
19. When `node.type` is "stackalloc_expression": returns `{ k: "array", items: initializer === undefined? []: namedChildren(initializer).map(expr) }`. [L385](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L385)
20. When `node.type` is "initializer_expression": returns `{ k: "array", items: namedChildren(node).map(expr) }`. [L388](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L388)
21. When `node.type` is "anonymous_object_creation_expression": returns `anonymousObject(node)`. [L399](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L399)
22. When `node.type` is "assignment_expression", and when `left` is `undefined`, or `right` is `undefined`: returns `OTHER`. [L403](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L403)
23. When `node.type` is "assignment_expression", and when `left` is not `undefined` and `right` is not `undefined`: returns `{ k: "assign", target: expr(left), value: expr(right) }`. [L403](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L403)
24. When `node.type` is "boolean_literal": returns `{ k: "bool", value: node.text === "true" }`. [L406](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L406)
25. When `node.type` is "integer_literal", and when `Number.isFinite(value)` holds: returns `{ k: "int", value }`. [L409](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L409)
26. When `node.type` is "integer_literal", and when `Number.isFinite(value)` does not hold: returns `OTHER`. [L409](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L409)
27. When no case matches: returns `other(node)`. [L412](../../packages/docgen/src/extract/endpoints/aspnet-syntax.ts#L412)

### `EvidenceReader.status`

[packages/docgen/src/extract/endpoints/fastapi-evidence.ts:383](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L383) · used by `DELETE /bookings/:id`, `POST /bookings`, `POST /bookings/:id/cancel`, `POST /bookings/:id/confirm`

1. When `hops` is more than 8: returns `undefined`. `hops` equal to 8 does not meet this condition. [L383](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L383)
2. When `helper?.kind` is "function", and when `statuses.size` is 1: returns `[...statuses][0]`. [L391](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L391)
3. When `helper?.kind` is "function", and when `statuses.size` is not 1: returns `undefined`. [L391](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L391)
4. Otherwise returns `this.statusOf(await this.world.resolve(node, scope))`. [L393](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L393)

### `EvidenceReader.statusOf`

[packages/docgen/src/extract/endpoints/fastapi-evidence.ts:399](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L399) · used by `DELETE /bookings/:id`, `POST /bookings`, `POST /bookings/:id/cancel`, `POST /bookings/:id/confirm`

1. When `target.kind` is "external", and when `name.startsWith("builtins.")` holds: returns "other". [L399](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L399)
2. When `target.kind` is "external", and when `HTTP_EXCEPTION.test(name)` holds, and when `status` is `undefined`, or `target.scope` is `undefined`: returns `undefined`. [L403](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L403)
3. When `target.kind` is "external", and when `HTTP_EXCEPTION.test(name)` holds, and when `status` is not `undefined` and `target.scope` is not `undefined`: returns `this.code(status, target.scope)`. [L403](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L403)
4. When `target.kind` is "external", and when `WEBSOCKET_EXCEPTION.test(name)` holds, and when `code` is not `undefined` and `/1008/.test(code.text)` holds: returns 403. [L409](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L409)
5. When `target.kind` is "external", and when `WEBSOCKET_EXCEPTION.test(name)` holds, and when `code` is `undefined`, or `/1008/.test(code.text)` does not hold: returns `undefined`. [L409](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L409)
6. When `target.kind` is "external": returns `undefined`. [L411](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L411)
7. When `cls` is `undefined`: returns `undefined`. [L414](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L414)
8. When inside `for (const ancestor of lineage.classes)`, and when `attribute?.kind` is "value": returns `this.code(attribute.node, bindings)`. [L420](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L420)
9. When inside `for (const ancestor of lineage.classes)`, and when `init?.kind` is not "definition": skips to the next one. [L422](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L422)
10. When inside `for (const ancestor of lineage.classes)`, and when `passed` is `undefined`, or `lineage.external.some((name) => HTTP_EXCEPTION.test(name))` does not hold: skips to the next one. [L426](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L426)
11. When inside `for (const ancestor of lineage.classes)`, and when `status` is not `undefined`: returns `this.code(status, scope)`. [L429](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L429)
12. Otherwise returns `undefined`. [L431](../../packages/docgen/src/extract/endpoints/fastapi-evidence.ts#L431)

### `PythonWorld.resolve`

[packages/docgen/src/extract/endpoints/python-scope.ts:141](../../packages/docgen/src/extract/endpoints/python-scope.ts#L141) · used by `DELETE /bookings/:id`, `POST /bookings`, `POST /bookings/:id/cancel`, `POST /bookings/:id/confirm`

1. When `hops` is more than `MAX_HOPS` (24): returns `unknown('\'${ clip(node.text) }\' leads through too many names to follow')`. `hops` equal to 24 does not meet this condition. [L141](../../packages/docgen/src/extract/endpoints/python-scope.ts#L141)
2. When `node.type` is "identifier": returns `this.lookup(node.text, scope, hops + 1)`. [L144](../../packages/docgen/src/extract/endpoints/python-scope.ts#L144)
3. When `node.type` is "attribute", and when `object` is `undefined`, or `name` is `undefined`: returns `unknown('\'${ clip(node.text) }\' could not be read')`. [L148](../../packages/docgen/src/extract/endpoints/python-scope.ts#L148)
4. When `node.type` is "attribute": returns `this.member(await this.resolve(object, scope, hops + 1), name, hops + 1)`. [L149](../../packages/docgen/src/extract/endpoints/python-scope.ts#L149)
5. When `node.type` is "subscript", and when (`target?.kind` is "class", or `target?.kind` is "external") and `alias` does not hold: returns `target`. [L156](../../packages/docgen/src/extract/endpoints/python-scope.ts#L156)
6. When `node.type` is "subscript", and when (`target?.kind` is not "class" and `target?.kind` is not "external"), or `alias` holds: returns `{ kind: "value", node, scope }`. [L156](../../packages/docgen/src/extract/endpoints/python-scope.ts#L156)
7. When `node.type` is "await", and when `inner` is `undefined`: returns `unknown("empty expression")`. [L161](../../packages/docgen/src/extract/endpoints/python-scope.ts#L161)
8. When `node.type` is "await", and when `inner` is not `undefined`: returns `this.resolve(inner, scope, hops + 1)`. [L161](../../packages/docgen/src/extract/endpoints/python-scope.ts#L161)
9. When `node.type` is "lambda": returns `{ kind: "function", name: "lambda", node, scope }`. [L164](../../packages/docgen/src/extract/endpoints/python-scope.ts#L164)
10. When `node.type` is "conditional_expression": returns `unknown('\'${ clip(node.text) }\' is chosen at runtime')`. [L166](../../packages/docgen/src/extract/endpoints/python-scope.ts#L166)
11. When `node.type` is "call", and when `callee` is `undefined`: returns `unknown("call without a callee")`. [L169](../../packages/docgen/src/extract/endpoints/python-scope.ts#L169)
12. When `node.type` is "call", and when `target.kind` is "class": returns `{ kind: "instance", cls: target, call: node, scope }`. [L171](../../packages/docgen/src/extract/endpoints/python-scope.ts#L171)
13. When `node.type` is "call", and when `target.kind` is "external", and when `wrapped` is not `undefined`: returns `this.resolve(wrapped, scope, hops + 1)`. [L175](../../packages/docgen/src/extract/endpoints/python-scope.ts#L175)
14. When `node.type` is "call", and when `target.kind` is "external": returns `{ kind: "external", name: '${ target.name }()', from: target.from, call: node, scope }`. [L176](../../packages/docgen/src/extract/endpoints/python-scope.ts#L176)
15. When `node.type` is "call", and when `target.kind` is "function": returns `this.returned(target, { node, scope }, hops + 1)`. [L178](../../packages/docgen/src/extract/endpoints/python-scope.ts#L178)
16. When `node.type` is "call", and when `target.kind` is "instance", and when `method?.kind` is "function": returns `this.returned(method, { node, scope }, hops + 1)`. [L181](../../packages/docgen/src/extract/endpoints/python-scope.ts#L181)
17. When `node.type` is "call", and when `target.kind` is "instance", and when `method?.kind` is not "function": returns `unknown('what \'${ clip(node.text) }\' returns could not be read')`. [L181](../../packages/docgen/src/extract/endpoints/python-scope.ts#L181)
18. When `node.type` is "call", and when `target.kind` is "unknown": returns `target`. [L183](../../packages/docgen/src/extract/endpoints/python-scope.ts#L183)
19. When `node.type` is "call", and when `target.kind` is not "unknown": returns `unknown('what \'${ clip(node.text) }\' returns could not be read')`. [L183](../../packages/docgen/src/extract/endpoints/python-scope.ts#L183)
20. When no case matches: returns `{ kind: "value", node, scope }`. [L186](../../packages/docgen/src/extract/endpoints/python-scope.ts#L186)

### `PythonWorld.returnValues`

[packages/docgen/src/extract/endpoints/python-scope.ts:203](../../packages/docgen/src/extract/endpoints/python-scope.ts#L203) · used by `DELETE /bookings/:id`, `POST /bookings`, `POST /bookings/:id/cancel`, `POST /bookings/:id/confirm`

1. When `body` is `undefined`: returns `[]`. [L203](../../packages/docgen/src/extract/endpoints/python-scope.ts#L203)
2. When `target.node.type` is "lambda": returns `[body]`. [L204](../../packages/docgen/src/extract/endpoints/python-scope.ts#L204)
3. Otherwise returns `[...within(body)].filter((node) => node.type === "return_statement").map((node) => node.kids[0]).filter((value): value is PyNode => value !== undefined && va…`. [L205](../../packages/docgen/src/extract/endpoints/python-scope.ts#L205)


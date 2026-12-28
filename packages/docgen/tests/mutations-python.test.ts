import path from 'node:path';
import { mutationSuite } from './helpers/mutations.js';

const WINDOW = 'Standard purchases can be refunded for 30 days.';
const PREMIUM = 'Premium purchases can be refunded for 60 days.';
const FEE = 'Standard refunds deduct 500 cents.';
const FULL = 'Premium refunds are paid in full.';
const INPUT = 'A total of zero or less is rejected with 422.';
const REFUSED = 'An ineligible refund is refused with 409 "Not eligible".';
const TOKEN = 'A caller without a token is answered with 401 "Sign in".';
const AMOUNT = 'The answer carries the amount in `refund_cents`.';
const AUDIT = 'The audit log is always empty.';

const APP = 'app.py';
mutationSuite('a FastAPI refund service', path.join(import.meta.dirname, 'fixtures/refund-fastapi-split'), [
  { surface: 'api-refund', text: AMOUNT, file: APP, line: 16 },
  { surface: 'api-refund', text: WINDOW, file: APP, line: 14 },
  { surface: 'api-refund', text: PREMIUM, file: 'policy.py', line: 2 },
  { surface: 'api-refund', text: FEE, file: 'pricing.py', line: 7 },
  { surface: 'api-refund', text: FULL, file: 'pricing.py', line: 6 },
  { surface: 'api-refund', text: INPUT, file: APP, line: 13 },
  { surface: 'api-refund', text: REFUSED, file: APP, line: 15 },
  { surface: 'api-refund', text: TOKEN, file: 'auth.py', line: 6 },
  { surface: 'api-audit', text: AUDIT, file: APP, line: 21 },
], [
  { name: 'the standard window is shortened', edit: [['policy.py', 'WINDOW_DAYS = 30', 'WINDOW_DAYS = 14']], reports: ['behaviour'], outdates: [WINDOW, REFUSED] },
  { name: 'the premium window is lengthened', edit: [['policy.py', 'WINDOW_DAYS = 60', 'WINDOW_DAYS = 90']], reports: ['behaviour'], outdates: [WINDOW, PREMIUM, REFUSED] },
  { name: 'the fee is raised', edit: [['policy.py', '= 500', '= 700']], reports: ['behaviour'], outdates: [FEE, AMOUNT] },
  { name: 'the window comparison becomes inclusive', edit: [[APP, 'days > (', 'days >= (']], reports: ['behaviour'], outdates: [WINDOW, REFUSED] },
  { name: 'a zero total is let through', edit: [[APP, 'total_cents <= 0', 'total_cents < 0']], reports: ['behaviour'], outdates: [INPUT] },
  { name: 'a refusal answers another status', edit: [[APP, '409', '400']], reports: ['behaviour'], outdates: [WINDOW, REFUSED] },
  { name: 'a message is reworded', edit: [[APP, '"Not eligible"', '"Too late"']], reports: ['behaviour'], outdates: [WINDOW, REFUSED] },
  { name: 'final sale no longer matters', edit: [[APP, 'final_sale or days', 'days']], reports: ['behaviour'], outdates: [WINDOW, REFUSED] },
  { name: 'or becomes and', edit: [[APP, 'final_sale or days', 'final_sale and days']], reports: ['behaviour'], outdates: [WINDOW, REFUSED] },
  { name: 'the premium test is inverted', edit: [['pricing.py', 'if premium:', 'if not premium:']], reports: ['behaviour'], outdates: [FULL, AMOUNT] },
  { name: 'the validity check is deleted', edit: [[APP, '    if total_cents <= 0 or days < 0:\n        raise HTTPException(422, "Invalid input")\n', '']], reports: ['behaviour'], outdates: [INPUT] },
  { name: 'a returned field is renamed', edit: [[APP, '"refund_cents"', '"amount"']], reports: ['behaviour'], outdates: [AMOUNT] },
  { name: 'the token check answers 403', edit: [['auth.py', '401', '403']], reports: ['behaviour'], outdates: [TOKEN] },
  { name: 'the token check is deleted from the helper', edit: [['auth.py', '    if not token:\n        raise HTTPException(401, "Sign in")\n', '']], reports: ['behaviour'], outdates: [TOKEN] },
  { name: 'the endpoint loses its guard', edit: [[APP, ', user=Depends(get_member)', '']], reports: ['security'] },
  { name: 'an administrator guard becomes a member guard', edit: [[APP, 'Depends(get_admin)', 'Depends(get_member)']], reports: ['security'] },
  { name: 'an endpoint is renamed', edit: [[APP, '"/audit"', '"/log"']], reports: ['breaking'] },
  { name: 'an endpoint changes method', edit: [[APP, '@app.get("/audit")', '@app.post("/audit")']], reports: ['breaking'] },
  { name: 'an endpoint is added', edit: [[APP, '@app.get("/health")', '@app.get("/version")\ndef version():\n    return {"version": 1}\n\n\n@app.get("/health")']], reports: ['additive'] },
  // Nothing a caller can notice.
  { name: 'a comment is added', edit: [[APP, '    if final_sale', '    # Final sale items never come back.\n    if final_sale']], reports: 'nothing' },
  { name: 'a docstring is added', edit: [['pricing.py', '    if premium:', '    """What to pay back."""\n    if premium:']], reports: 'nothing' },
  { name: 'a line is wrapped', edit: [[APP, 'return {"refund_cents": refund(total_cents, premium)}', 'return {\n        "refund_cents": refund(\n            total_cents,\n            premium,\n        ),\n    }']], reports: 'nothing' },
  { name: 'quotes are changed', edit: [[APP, '"Not eligible"', "'Not eligible'"]], reports: 'nothing' },
  { name: 'imports are reordered', edit: [[APP, 'from auth import get_admin, get_member\nfrom policy import PREMIUM_WINDOW_DAYS, STANDARD_WINDOW_DAYS\n', 'from policy import STANDARD_WINDOW_DAYS, PREMIUM_WINDOW_DAYS\nfrom auth import get_member, get_admin\n']], reports: 'nothing' },
  { name: 'a constant nothing uses is changed', edit: [['policy.py', 'UNRELATED_LIMIT = 10', 'UNRELATED_LIMIT = 20']], reports: 'nothing' },
  { name: 'a readme is added', edit: [['README.md', null, '# Refunds\n']], reports: 'nothing' },
  { name: 'functions swap places', edit: [['auth.py', 'def get_member(token: str):\n    if not token:\n        raise HTTPException(401, "Sign in")\n    return token\n\n\n', ''], ['auth.py', '"Admins only")\n    return token', '"Admins only")\n    return token\n\n\ndef get_member(token: str):\n    if not token:\n        raise HTTPException(401, "Sign in")\n    return token']], reports: 'nothing' },
  // Equivalent, and reported: reading code as text cannot tell these from a change.
  { name: 'a local value is named first', edit: [['pricing.py', 'return max(0, total_cents - STANDARD_FEE_CENTS)', 'left = total_cents - STANDARD_FEE_CENTS\n    return max(0, left)']], reports: 'nothing', overReported: true },
  { name: 'a comparison is written the other way round', edit: [[APP, 'total_cents <= 0', '0 >= total_cents']], reports: 'nothing', overReported: true },
]);

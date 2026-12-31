import path from 'node:path';
import { mutationSuite } from './helpers/mutations.js';

const FILE = 'main.go';
const LIMIT = 'Three open loans are the limit for everyone but staff.';
const PERIOD = 'A loan runs for 21 days.';
const STAFF = 'A staff loan runs for 90 days.';
const RENEW = 'A loan cannot be renewed more than twice, nor when the item is reserved.';
const RATE = 'A late return costs 25 cents a day.';
const CAP = 'The fine is never more than 1000 cents.';

mutationSuite('a Go loans service', path.join(import.meta.dirname, '../../../bench/ai/cases/loans'), [
  { surface: 'api-root', text: LIMIT, file: FILE, line: 44 },
  { surface: 'api-root', text: PERIOD, file: FILE, line: 48 },
  { surface: 'api-root', text: STAFF, file: FILE, line: 50 },
  { surface: 'api-renew', text: RENEW, file: FILE, line: 62 },
  { surface: 'api-return', text: RATE, file: FILE, line: 31 },
  { surface: 'api-return', text: CAP, file: FILE, line: 33 },
], [
  { name: 'the limit is raised', edit: [[FILE, 'maxOpenLoans   = 3', 'maxOpenLoans   = 5']], reports: ['behaviour'], outdates: [LIMIT] },
  { name: 'the staff period is shortened', edit: [[FILE, 'staffLoanDays  = 90', 'staffLoanDays  = 60']], reports: ['behaviour'], outdates: [STAFF] },
  { name: 'either becomes both', edit: [[FILE, 'body.Reserved || body', 'body.Reserved && body']], reports: ['behaviour'], outdates: [RENEW] },
  { name: 'staff lose the exemption', edit: [[FILE, '!body.Staff && body.OpenLoans', 'body.OpenLoans']], reports: ['behaviour'], outdates: [LIMIT] },
  { name: 'the cap is removed', edit: [[FILE, '\tif total > maxFine {\n\t\treturn maxFine\n\t}\n', '']], reports: ['behaviour'], outdates: [CAP] },
  { name: 'the rate changes', edit: [[FILE, 'finePerDay     = 25', 'finePerDay     = 30']], reports: ['behaviour'], outdates: [RATE, CAP] },
  { name: 'an unreadable body is ignored', edit: [[FILE, '\t\thttp.Error(w, "bad request", http.StatusBadRequest)\n\t\treturn\n\t}\n\tif body.Reserved', '\t\tbody = request{}\n\t}\n\tif body.Reserved']], reports: ['behaviour'], outdates: [RENEW] },
  { name: 'a route is removed', edit: [[FILE, '\tr.Post("/loans/renew", renew)\n', '']], reports: ['breaking'] },
  { name: 'constants are aligned differently', edit: [[FILE, '\tmaxFine        = 1000\n\tloanDays       = 21\n', '\tmaxFine = 1000\n\n\tloanDays = 21\n']], reports: 'nothing' },
  { name: 'constants change order', edit: [[FILE, '\tmaxOpenLoans   = 3\n\trenewalLimit   = 2\n', '\trenewalLimit   = 2\n\tmaxOpenLoans   = 3\n']], reports: 'nothing' },
  { name: 'a comment is added', edit: [[FILE, 'func fine(', '// fine is what a late return costs.\nfunc fine(']], reports: 'nothing' },
  { name: 'a local name is changed', edit: [[FILE, '\ttotal := daysOverdue * finePerDay\n\tif total > maxFine {\n\t\treturn maxFine\n\t}\n\treturn total\n', '\tdue := daysOverdue * finePerDay\n\tif due > maxFine {\n\t\treturn maxFine\n\t}\n\treturn due\n']], reports: 'nothing', overReported: true },
]);

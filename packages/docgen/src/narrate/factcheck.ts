import { openAccess } from '../analysis/access.js';
import type { EndpointFacts, GuideClaim, GuideUnknown, RemovedClaim } from './types.js';

/**
 * Check generated claims against what static analysis already established.
 *
 * A citation proves a claim points at real code. It does not prove the claim
 * agrees with the facts on record — a model can cite a real handler and still
 * name an endpoint that does not exist, call a route protected when no guard
 * is declared on it, or call it public when one is. These checks need no model
 * and cannot be talked out of their answer, so they run before the
 * verification pass.
 *
 * They are deliberately one-sided. Removing a true statement costs a sentence;
 * publishing a false one about access control can cost a great deal more. So an
 * access claim that disagrees with the declared guards is never published: it
 * is removed and asked.
 */

export interface FactCheckResult {
  readonly kept: readonly GuideClaim[];
  readonly removed: readonly Omit<RemovedClaim, 'sectionId'>[];
  /** Questions raised by a claim the facts neither support nor refute. */
  readonly questions: readonly GuideUnknown[];
}

export interface EndpointRef {
  readonly method: string;
  readonly path: string;
}

interface Mention extends EndpointRef {
  /** Offset of the mention in the claim text. */
  readonly index: number;
}

const METHOD = '(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)';
const PATH = '(/[A-Za-z0-9_\\-./:{}<>*\\[\\]]*)';
/** `GET /api/users/{id}`, `GET/api/users`, with or without backticks around either part. */
const ENDPOINT_MENTION = new RegExp(`(?<![A-Za-z])\`?${METHOD}\`?\\s*\`?${PATH}`, 'gi');
/** "a GET request to /api/users". */
const REQUEST_TO = new RegExp(
  `(?<![A-Za-z])\`?${METHOD}\`?\\s+(?:requests?|calls?)\\s+(?:to|for|on|at|against)\\s+\`?${PATH}`,
  'gi',
);

/** What a validator inspects. "does not check the request body" is about validation, not about access. */
const VALIDATION_OBJECT = String.raw`(?:request|response|body|payload|input|schema|argument|arg|param|parameter|data|value|field|shape|format|type|content|query)`;
/** Words that make a sentence about who may call a route. Deliberately wide; "user" is not here. */
const ACCESS_WORD = String.raw`(?:(?:un)?auth\w*|log(?:ged)?[- ]?in|login|sign(?:ed)?[- ]?in|tokens?|jwts?|bearer|sessions?|permissions?|roles?|rbac|acls?|scopes?|privileges?|credentials?|api[- ]?keys?|passwords?|cookies?|guards?|sso|oauth\w*|access|identit\w*|callers?|clients?|admin\w*|owner\w*|ownership)`;

/** Wording that says access is NOT restricted. Tested first, and removed before the next test. */
const ASSERTS_PUBLIC: readonly RegExp[] = [
  /\b(?:does|do|did|is|are|was|were)(?:n't|\s+not)\s+(?:protected|guarded|secured|restricted|authenticated|gated)\w*[^.]*/i,
  // "does not require/need/enforce/check ...". This stays broad on purpose: missing a real "needs no
  // authentication" claim is the dangerous direction, so it is narrowed by a deny-list, not an
  // allow-list. The one exclusion is a validator-style sentence, where what is not checked is
  // plainly the request itself ("does not check the request body") and no access word appears later
  // in the sentence. "does not check the request for authentication" is still a claim.
  new RegExp(
    String.raw`\b(?:does|do|did|is|are|was|were)(?:n't|\s+not)\s+(?:require|need|enforce)\w*\b` +
      String.raw`(?!\s+(?:(?:the|its|any|an?|that|this|whether|if)\s+)*${VALIDATION_OBJECT}s?\b(?![^.]*\b${ACCESS_WORD}\b))[^.]*`,
    'i',
  ),
  // "does not check" says what a handler leaves out, which is about access only when it names who
  // calls or what they present: "does not check the booking's status" is a rule about bookings.
  new RegExp(String.raw`\b(?:does|do|did|is|are|was|were)(?:n't|\s+not)\s+check\w*\b(?=[^.]*(?<![/\w])(?:${ACCESS_WORD}|who|anything|users?)\b)[^.]*`, 'i'),
  // The same, said the other way round: "permissions are not checked".
  new RegExp(String.raw`(?<![/\w])${ACCESS_WORD}\s+(?:[\w-]+\s+){0,3}?(?:is|are|was|were)(?:n't|\s+not)\s+checked\b[^.]*`, 'i'),
  /\b(?:needn't|need\s+not|doesn't\s+need|don't\s+need)\b[^.]*/i,
  /\b(?:requires?|needs?|has|have|with|performs?|applies|enforces?)\s+no\s+(?:auth\w*|log[- ]?in|login|tokens?|credentials?|guards?|session|api[- ]?keys?|permission\w*|access\s+control)\w*/i,
  /\bno\s+(?:auth\w*|log[- ]?in|login|tokens?|credentials?|guards?|session|api[- ]?keys?|permissions?)\s+(?:is\s+|are\s+)?(?:required|needed|necessary|enforced|checked|applied|declared)\b/i,
  /\bno\s+guard\b[^.]*/i,
  /\bwithout\s+(?:any\s+)?(?:auth\w*|logging\s+in|signing\s+in|being\s+(?:logged|signed)\s+in|a\s+tokens?|tokens?|credentials?|log[- ]?in|login|a\s+session|an?\s+api[- ]?key)\b/i,
  /\b(?:is|are|remains?|stays?|left)\s+(?:completely\s+|fully\s+|entirely\s+)?(?:public|publicly\s+\w+|unauthenticated|unprotected|unguarded|unsecured|anonymous|open)\b/i,
  /\bopen\s+to\s+(?:anyone|everyone|all|the\s+public|anonymous|unauthenticated)\b[^.]*/i,
  /\b(?:anyone|anybody|everyone|any\s+(?:caller|client|user|visitor))\s+(?:can|may|is\s+able\s+to)\b/i,
  /\b(?:allows?|accepts?|permits?|serves?)\s+(?:unauthenticated|anonymous|public)\b[^.]*/i,
  /\b(?:unauthenticated|anonymous)\s+(?:users?|callers?|clients?|requests?|access|visitors?)\s+(?:can|may|are\s+allowed|is\s+allowed|is\s+permitted|are\s+permitted|are\s+accepted)\b/i,
  /\bavailable\s+(?:to|for)\s+(?:unauthenticated|anonymous|everyone|anyone)\b/i,
  /\bno\s+(?:endpoints?|routes?|requests?|apis?)\s+(?:requires?|needs?|is|are)\b[^.]*/i,
];

/** Wording that says access IS restricted. Applied to what is left after the public phrases are removed. */
const ASSERTS_PROTECTED: readonly RegExp[] = [
  /\b(?:requires?|required|requiring|needs?|must|have\s+to|has\s+to|only|restricted|limited|protected|guarded|secured|gated|behind|wrapped|rejects?|rejected|den(?:y|ies|ied)|refus(?:e|es|ed)|block(?:s|ed)?|turn(?:s|ed)?\s+away|forbid(?:s|den)?)\b[^.]*?(?:authenticat|authori[sz]|\blog(?:ged)?[- ]?in\b|\blogin\b|\bsign(?:ed)?[- ]?in\b|\btokens?\b|\bjwts?\b|\bbearer\b|\bsessions?\b|\bpermissions?\b|\broles?\b|\badmin\w*\b|\bcredentials?\b|\bapi[- ]?keys?\b|\bguards?\b|\bsso\b|\boauth\w*\b|\bowners?\b|\bsuperusers?\b|\bstaff\b|\bmoderators?\b|x-api-key|unauthori[sz]ed|unauthenticated|\b401\b|\b403\b)/i,
  /(?:authenticat\w*|authori[sz]\w*|\blog(?:ged)?[- ]?in\b|\bsign(?:ed)?[- ]?in\b|\btokens?\b|\bjwts?\b|\bsessions?\b|\bpermissions?\b|\broles?\b|\bapi[- ]?keys?\b)[^.]*?\b(?:required|needed|mandatory|enforced|checked|verified|validated)\b/i,
  /\bchecks?\s+(?:that\s+|whether\s+|if\s+)?the\s+(?:caller|user|requester|client|request)\s+(?:is|has|holds|belongs)\b/i,
  /\b(?:authenticated|authori[sz]ed|logged[- ]in|signed[- ]in)\s+(?:users?|callers?|clients?|requests?|members?|accounts?)\b/i,
  /\b(?:unauthenticated|unauthori[sz]ed|anonymous)\s+(?:users?|callers?|clients?|requests?)\s+(?:are|is|get|receive|cannot|can't|may\s+not)\b/i,
  /\b(?:guarded|protected|wrapped|secured|gated)\s+(?:by|with|in|on)\b/i,
  /\b(?:is|are)\s+(?:protected|guarded|secured|restricted|gated|private)\b/i,
  /\bbehind\b[^.]*\b(?:sso|login|auth\w*|gateway|firewall|vpn)\b/i,
  /\bonly\b[^.]*\b(?:can|may|are\s+allowed|is\s+allowed|able\s+to)\b/i,
];

/** A statement about every endpoint at once. */
const UNIVERSAL =
  /\b(?:every|all|each|any|no)\s+(?:of\s+the\s+)?(?:\w+\s+)?(?:endpoints?|routes?|requests?|apis?|paths?|calls?|handlers?)\b|\bthe\s+(?:whole|entire)\s+(?:api|service|application|app)\b|\bglobally\b|\beverything\b|\bapplication[- ]wide\b/i;

const OUTBOUND_VERB =
  /\b(?:calls?|calling|called|requests?|requesting|sends?|sending|sent|posts?\s+to|fetch(?:es|ing)?|forwards?|forwarding|prox(?:y|ies)|hits?|invok(?:es?|ing)|quer(?:y|ies)|contacts?|notif(?:y|ies)|pings?|talks?\s+to|uses?)\b/i;
/** A host, or a word that places the endpoint on someone else's service. */
const FOREIGN_PLACE =
  /https?:\/\/|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|io|net|org|dev|co|cloud|app|ai)\b|\b(?:external|third[- ]party|upstream|downstream|vendor|partner|remote)\s+(?:service|api|system|server|provider)s?\b/i;

type Assertion = 'protected' | 'public' | 'mixed' | 'none';

export function factCheckClaims(
  claims: readonly GuideClaim[],
  endpoints: EndpointFacts,
  /** The endpoint the section is about, when it is about one. */
  subject?: EndpointRef,
  /** `access: false` checks only that named endpoints exist. */
  options: { readonly access?: boolean } = {},
): FactCheckResult {
  const kept: GuideClaim[] = [];
  const removed: Omit<RemovedClaim, 'sectionId'>[] = [];
  const questions: GuideUnknown[] = [];

  for (const original of claims) {
    // Sanitised text writes `<`, `>`, `[` and `]` as entities; paths use them.
    const claim = { ...original, text: decodeForMatching(original.text) };
    const mentions = findMentions(claim.text);

    // Only checkable when there are endpoints on record.
    const invented =
      endpoints.length === 0
        ? undefined
        : mentions.find(
            (mention) => candidates(endpoints, mention).length === 0 && !isOutbound(claim.text, mention),
          );
    if (invented !== undefined) {
      removed.push({
        text: original.text,
        stage: 'fact-check',
        reason:
          `It names ${invented.method} ${invented.path}, which is not among the endpoints ` +
          'extracted from this repository.',
      });
      continue;
    }

    const assertion = options.access === false ? 'none' : classify(claim.text);
    if (assertion !== 'none') {
      const verdict = checkAccess(assertion, claim.text, mentions, endpoints, subject);
      if (verdict !== undefined) {
        removed.push({ text: original.text, stage: 'fact-check', reason: verdict.reason });
        questions.push(verdict.question);
        continue;
      }
    }

    kept.push(original);
  }

  return { kept, removed, questions: dedupeQuestions(questions) };
}

function decodeForMatching(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#124;/g, '|');
}

function findMentions(text: string): readonly Mention[] {
  const found = new Map<string, Mention>();
  for (const pattern of [ENDPOINT_MENTION, REQUEST_TO]) {
    for (const match of text.matchAll(new RegExp(pattern.source, 'gi'))) {
      const mention = {
        method: (match[1] as string).toUpperCase(),
        path: trimPath(match[2] as string),
        index: match.index ?? 0,
      };
      const key = `${mention.method} ${mention.path}`;
      if (!found.has(key)) found.set(key, mention);
    }
  }
  return [...found.values()];
}

/**
 * Whether a named endpoint belongs to another service this one calls.
 *
 * "It calls Stripe with POST /v1/charges" names a real endpoint that extraction
 * of this repository will never contain. But the test has to be about that
 * endpoint, not about the sentence: "it sends a confirmation and exposes POST
 * /admin/wipe" contains an outbound verb and still claims an endpoint of ours.
 * So the endpoint must follow an outbound verb within its own clause, and that
 * clause must say whose it is: a host, a named provider, or a possessive.
 */
function isOutbound(text: string, mention: Mention): boolean {
  const clause = clauseAround(text, mention.index);
  const before = clause.text.slice(0, clause.offset);
  const after = clause.text.slice(clause.offset);

  // "Stripe's POST /v1/charges", "POST /v1/charges on the Stripe API".
  if (/\b[A-Z][A-Za-z0-9]+'s\s+`?$/.test(before)) return true;
  if (/^\S+\s+\S*\s*(?:on|of|at|in|from)\s+(?:the\s+)?[A-Z][A-Za-z0-9]+(?:'s)?\s+(?:API|service|server|endpoint)/.test(after)) return true;

  if (!OUTBOUND_VERB.test(before)) return false;
  return FOREIGN_PLACE.test(clause.text) || namesProvider(before, clause.startsSentence);
}

/** A capitalised name that is not just the first word of the sentence. */
function namesProvider(before: string, startsSentence: boolean): boolean {
  const words = before.split(/\s+/).filter((word) => word.length > 0);
  return words.some((word, index) => {
    if (index === 0 && startsSentence) return false;
    const bare = word.replace(/[`'",.:;()]/g, '');
    return /^[A-Z][A-Za-z0-9]{2,}$/.test(bare) && !/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|HTTP|HTTPS|JSON|API|URL|JWT|SQL|It|The|This|That|When|If|Then|After|Before)$/.test(bare);
  });
}

function clauseAround(text: string, index: number): { text: string; offset: number; startsSentence: boolean } {
  // Clause boundaries: sentence ends, commas and semicolons, and coordinating words.
  const boundary = /[.;!?]\s+|,\s+|\s+(?:and|then|but|while|whereas|so)\s+/g;
  let start = 0;
  let end = text.length;
  let startsSentence = true;
  for (const match of text.matchAll(boundary)) {
    const at = match.index ?? 0;
    if (at + match[0].length <= index) {
      start = at + match[0].length;
      startsSentence = /^[.!?]/.test(match[0]);
    } else if (at >= index) {
      // A path may contain a full stop followed by a space only at its end.
      end = at;
      break;
    }
  }
  return { text: text.slice(start, end), offset: index - start, startsSentence };
}

/** A caller without credentials is refused. */
const TURNED_AWAY = (() => {
  const missing = String.raw`\b(?:without|has\s+no|have\s+no|with\s+no|lacks?|lacking|missing)\s+(?:any\s+|a\s+|an\s+|the\s+)?(?:valid\s+)?(?:auth\w*|tokens?|credentials?|log[- ]?in|login|session|api[- ]?key|signing\s+in|logging\s+in)\b`;
  const refused = String.raw`\b(?:40[13]|reject\w*|refus\w*|den(?:y|ies|ied)|turned\s+away|unauthori[sz]ed|forbidden|fails?)\b`;
  return new RegExp(`${missing}[^.]*?${refused}|${refused}[^.]*?${missing}`, 'i');
})();

/** What a claim says about access, sentence by sentence. */
export function classify(text: string): Assertion {
  let isPublic = false;
  let isProtected = false;
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    // "Without a token it answers 401" says the opposite of "works without a token".
    if (TURNED_AWAY.test(sentence)) {
      isProtected = true;
      continue;
    }
    let rest = sentence;
    for (const pattern of ASSERTS_PUBLIC) {
      if (pattern.test(rest)) {
        isPublic = true;
        // Removed so "does not require authentication" is not then read as requiring it.
        rest = rest.replace(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`), ' ');
      }
    }
    if (ASSERTS_PROTECTED.some((pattern) => pattern.test(rest))) isProtected = true;
  }
  if (isPublic && isProtected) return 'mixed';
  if (isPublic) return 'public';
  return isProtected ? 'protected' : 'none';
}

interface AccessVerdict {
  readonly reason: string;
  readonly question: GuideUnknown;
}

function checkAccess(
  assertion: Exclude<Assertion, 'none'>,
  text: string,
  mentions: readonly Mention[],
  endpoints: EndpointFacts,
  subject: EndpointRef | undefined,
): AccessVerdict | undefined {
  // The section's own endpoint and every endpoint the sentence names. "Like
  // DELETE /users/:id, this endpoint requires authentication" is about both.
  const targets: EndpointRef[] = [];
  for (const target of [...(subject === undefined ? [] : [subject]), ...mentions]) {
    if (candidates(endpoints, target).length === 0) continue;
    if (!targets.some((known) => known.method === target.method && known.path === target.path)) targets.push(target);
  }

  if (targets.length === 0) {
    if (endpoints.length === 0 || !UNIVERSAL.test(text)) return undefined;
    const unguarded = endpoints.filter((endpoint) => endpoint.middleware.length === 0);
    const guarded = endpoints.filter((endpoint) => endpoint.middleware.length > 0);
    if ((assertion === 'protected' || assertion === 'mixed') && unguarded.length > 0) {
      return {
        reason:
          `It says access is restricted across the API, but ${unguarded.length} extracted endpoint(s) declare ` +
          'no guard on the route. Raised as a question instead.',
        question: {
          id: 'guard-all-endpoints',
          question: 'Is every endpoint protected by authentication or authorisation?',
          why:
            `The generated description said so, but no guard is declared on ${unguarded.length} route(s), for example ` +
            `${listEndpoints(unguarded)}. A guard applied globally would not be visible on the route.`,
          options: ['Yes, a global guard covers them', 'No, some are public', 'Neither of these'],
        },
      };
    }
    if ((assertion === 'public' || assertion === 'mixed') && guarded.length > 0) {
      return {
        reason:
          `It says the API needs no authentication, but ${guarded.length} extracted endpoint(s) declare a guard. ` +
          'Raised as a question instead.',
        question: {
          id: 'public-all-endpoints',
          question: 'Is the whole API open without authentication?',
          why:
            `The generated description said so, but a guard is declared on ${guarded.length} route(s), for example ` +
            `${listEndpoints(guarded)}.`,
          options: ['No, those routes are protected', 'Yes, the declared guards do not restrict access', 'Neither of these'],
        },
      };
    }
    return undefined;
  }

  // Several endpoints can share a tail, so each target is a set of candidates.
  const someUnguarded = (target: EndpointRef): boolean =>
    candidates(endpoints, target).some((endpoint) => endpoint.middleware.length === 0);
  const allGuarded = (target: EndpointRef): boolean =>
    candidates(endpoints, target).every((endpoint) => endpoint.middleware.length > 0);

  const claimedProtected =
    assertion === 'protected'
      ? targets.find(someUnguarded)
      : assertion === 'mixed' && targets.every(someUnguarded)
        ? targets[0]
        : undefined;
  if (claimedProtected !== undefined) {
    const { method, path } = claimedProtected;
    const open = candidates(endpoints, claimedProtected).map((endpoint) => openAccess(endpoint)).find((text) => text !== undefined);
    // No guard on the route does not prove there is none: it may be applied
    // globally. So this is neither published nor denied. It is asked.
    return {
      reason: `It says ${method} ${path} is protected, but ${open ?? 'no guard is declared on that route'}. Raised as a question instead.`,
      question: {
        id: `guard-${slugify(`${method}-${path}`)}`,
        question: `Is ${method} ${path} protected by authentication or authorisation?`,
        why:
          open !== undefined
            ? `The generated description said it is, but static analysis could not confirm it: ${open}.`
            : 'The generated description said it is, but static analysis found no guard declared on ' +
              'the route itself. A guard applied globally would not be visible there.',
        options: ['Yes, a global guard covers it', 'No, it is public', 'Neither of these'],
      },
    };
  }

  const claimedPublic =
    assertion === 'public'
      ? targets.find(allGuarded)
      : assertion === 'mixed' && targets.every(allGuarded)
        ? targets[0]
        : undefined;
  if (claimedPublic !== undefined) {
    const { method, path } = claimedPublic;
    const guards = [
      ...new Set(candidates(endpoints, claimedPublic).flatMap((endpoint) => endpoint.middleware)),
    ].sort();
    return {
      reason:
        `It says ${method} ${path} needs no authentication, but a guard is declared on that route. ` +
        'Raised as a question instead.',
      question: {
        id: `public-${slugify(`${method}-${path}`)}`,
        question: `Is ${method} ${path} really open without authentication?`,
        why:
          `The generated description said it is, but the route declares ${guards.length === 1 ? 'the guard' : 'the guards'} ` +
          `${guards.slice(0, 5).join(', ')}.`,
        options: ['No, the guard restricts it', 'Yes, that guard does not restrict access', 'Neither of these'],
      },
    };
  }

  // Nothing contradicts the claim, but something nobody could read runs before the handler.
  const unread = assertion === 'public' ? targets.find((target) => candidates(endpoints, target).some((endpoint) => endpoint.access?.status === 'unresolved')) : undefined;
  if (unread !== undefined) {
    const { method, path } = unread;
    const open = candidates(endpoints, unread).map((endpoint) => openAccess(endpoint)).find((text) => text !== undefined);
    return {
      reason: `It says ${method} ${path} needs no authentication, but static analysis left that open: ${open ?? 'authentication status unresolved'}. Raised as a question instead.`,
      question: {
        id: `public-${slugify(`${method}-${path}`)}`,
        question: `Is ${method} ${path} really open without authentication?`,
        why: `The generated description said it is, but static analysis could not establish what runs before it: ${open ?? 'authentication status unresolved'}.`,
        options: ['No, it needs authentication', 'Yes, it is public', 'Neither of these'],
      },
    };
  }

  return undefined;
}

function listEndpoints(endpoints: EndpointFacts): string {
  const shown = endpoints
    .slice(0, 5)
    .map((endpoint) => `${endpoint.method} ${endpoint.path}`)
    .join(', ');
  return endpoints.length > 5 ? `${shown}, and ${endpoints.length - 5} more` : shown;
}

/** Extracted endpoints a mention could be: an exact match, or the mention as the tail of a mounted path. */
function candidates(endpoints: EndpointFacts, mention: EndpointRef): EndpointFacts {
  const wanted = segments(mention.path);
  const method = mention.method.toUpperCase();
  const sameMethod = endpoints.filter((endpoint) => endpoint.method === method || endpoint.method === 'ALL');

  const exact = sameMethod.filter((endpoint) => matches(segments(endpoint.path), wanted));
  if (exact.length > 0) return exact;

  // Prose is usually written from the router file, where `/articles` is the
  // whole path; the application mounts it at `/api/articles`. A tail made only
  // of parameters would match almost anything, so it must name something.
  if (!wanted.some((segment) => !isParameter(segment))) return [];
  return sameMethod.filter((endpoint) => {
    const actual = segments(endpoint.path);
    if (actual.length <= wanted.length) return false;
    const tail = actual.slice(actual.length - wanted.length);
    // The tail must share a fixed word with the mention. Otherwise `/nope`
    // would be "the tail" of `/orders/:id`, since a parameter accepts anything.
    const sharesWord = tail.some((segment, index) => !isParameter(segment) && segment.toLowerCase() === wanted[index]?.toLowerCase());
    return sharesWord && matches(tail, wanted);
  });
}

function matches(actual: readonly string[], wanted: readonly string[]): boolean {
  if (actual.length !== wanted.length) return false;
  return actual.every((segment, index) => {
    const other = wanted[index] as string;
    // A declared parameter accepts any value the prose puts there: `/users/42`.
    if (isParameter(segment)) return true;
    // A parameter in prose stands for a declared one, never for a fixed word:
    // `/users/:id` is not `/users/export`.
    if (isParameter(other)) return false;
    return segment.toLowerCase() === other.toLowerCase();
  });
}

function isParameter(segment: string): boolean {
  return /^(?::|\{|<|\[|\*)/.test(segment) || /[}>\]]$/.test(segment);
}

function segments(path: string): readonly string[] {
  return trimPath(path)
    .split('/')
    .filter((segment) => segment !== '');
}

function trimPath(path: string): string {
  const trimmed = path
    .replace(/[`"')]+$/, '')
    .replace(/[.,;:!?]+$/, '')
    .replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70);
}

function dedupeQuestions(questions: readonly GuideUnknown[]): readonly GuideUnknown[] {
  const seen = new Set<string>();
  return questions.filter((question) => {
    if (seen.has(question.id)) return false;
    seen.add(question.id);
    return true;
  });
}

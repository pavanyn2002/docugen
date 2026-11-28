/**
 * English inflection as Rails and Laravel apply it to route and table names.
 *
 * Both frameworks derive names by convention: `resources :articles` nests under
 * `:article_id`, `Route::resource('photos')` binds `{photo}`, and
 * `foreignId('team_id')->constrained()` points at `teams`. The rules here are
 * the common subset of ActiveSupport's and Laravel's inflectors. A word outside
 * that subset is returned unchanged rather than mangled, so a wrong guess shows
 * up as an odd-looking name instead of a plausible wrong one.
 */

const IRREGULAR: ReadonlyMap<string, string> = new Map([
  ['people', 'person'],
  ['men', 'man'],
  ['women', 'woman'],
  ['children', 'child'],
  ['mice', 'mouse'],
  ['geese', 'goose'],
  ['feet', 'foot'],
  ['teeth', 'tooth'],
  ['media', 'medium'],
  ['data', 'datum'],
  ['criteria', 'criterion'],
  ['analyses', 'analysis'],
  ['indices', 'index'],
  ['matrices', 'matrix'],
  ['vertices', 'vertex'],
  ['movies', 'movie'],
  ['shoes', 'shoe'],
  ['zombies', 'zombie'],
]);

/** Words that are the same in both numbers. */
const UNCOUNTABLE: ReadonlySet<string> = new Set([
  'equipment',
  'information',
  'rice',
  'money',
  'species',
  'series',
  'fish',
  'sheep',
  'news',
  'metadata',
  'staff',
  'feedback',
  'software',
  'police',
]);

/** Apply a rule to the last underscore- or hyphen-separated word, preserving the rest. */
function onLastWord(name: string, rule: (word: string) => string): string {
  const cut = Math.max(name.lastIndexOf('_'), name.lastIndexOf('-'));
  return name.slice(0, cut + 1) + rule(name.slice(cut + 1));
}

export function singularize(name: string): string {
  return onLastWord(name, (word) => {
    const lower = word.toLowerCase();
    if (UNCOUNTABLE.has(lower)) return word;
    const irregular = IRREGULAR.get(lower);
    if (irregular !== undefined) return irregular;
    if (/(ss|us|is)$/.test(lower)) return word;
    if (/([^aeiouy]|qu)ies$/.test(lower)) return `${word.slice(0, -3)}y`;
    if (/(x|ch|ss|sh|zz)es$/.test(lower)) return word.slice(0, -2);
    if (/(bus|alias|status|virus|octopus|campus|bonus)es$/.test(lower)) return word.slice(0, -2);
    if (/(hero|potato|tomato|echo|veto)es$/.test(lower)) return word.slice(0, -2);
    if (/[^s]s$/.test(lower)) return word.slice(0, -1);
    return word;
  });
}

export function pluralize(name: string): string {
  return onLastWord(name, (word) => {
    const lower = word.toLowerCase();
    if (UNCOUNTABLE.has(lower)) return word;
    for (const [plural, singular] of IRREGULAR) {
      if (singular === lower) return plural;
      if (plural === lower) return word;
    }
    if (/([^aeiouy]|qu)y$/.test(lower)) return `${word.slice(0, -1)}ies`;
    if (/(s|x|z|ch|sh)$/.test(lower)) return `${word}es`;
    if (/(hero|potato|tomato|echo|veto)$/.test(lower)) return `${word}es`;
    return `${word}s`;
  });
}

/** `BlogPost` -> `blog_post`, `HTTPLog` -> `http_log`. */
export function underscore(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

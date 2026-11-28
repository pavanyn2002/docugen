/** Shared path helpers for endpoint extraction. */

/** Join a mount prefix with a route path, collapsing slashes. */
export function joinPath(prefix: string, routePath: string): string {
  const combined = `/${prefix}/${routePath}`.replace(/\/+/g, '/');
  return combined.length > 1 ? combined.replace(/\/$/, '') : '/';
}

/** Dynamic segment names in `:id`, `[id]`, and `{id}` syntax. */
export function paramsOf(routePath: string): readonly string[] {
  return routePath
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return segment.slice(1).replace(/[?*+]$/, '');
      const bracket = /^\[\.{0,3}(.+)\]$/.exec(segment);
      if (bracket?.[1] !== undefined) return bracket[1];
      const brace = /^\{(.+)\}$/.exec(segment);
      if (brace?.[1] !== undefined) return brace[1];
      return undefined;
    })
    .filter((name): name is string => name !== undefined && name.length > 0);
}

/**
 * Drop the regular expression Express allows after a named parameter:
 * `/:pk([0-9a-f-]+)` and `/:id(\\d+)?` route as `/:pk` and `/:id?`. The pattern
 * constrains what matches but is not part of the documented path, and left in
 * place it became the parameter's name. Parentheses are matched with nesting,
 * since the patterns themselves group.
 */
export function stripParamPatterns(routePath: string): string {
  let result = '';
  let index = 0;
  while (index < routePath.length) {
    const param = /^:[A-Za-z_$][\w$]*\(/.exec(routePath.slice(index));
    if (param === null) {
      result += routePath[index] as string;
      index += 1;
      continue;
    }
    const open = index + param[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let cursor = open; cursor < routePath.length; cursor += 1) {
      const char = routePath[cursor];
      if (char === '\\') { cursor += 1; continue; }
      if (char === '(') depth += 1;
      else if (char === ')' && (depth -= 1) === 0) { close = cursor; break; }
    }
    if (close === -1) return routePath;
    result += param[0].slice(0, -1);
    index = close + 1;
  }
  return result;
}

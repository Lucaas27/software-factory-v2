/**
 * Helpers for the one thing that needs SQL text built at run time: a list after IN. Values always travel as bound
 * parameters; nothing a person or a provider typed is ever pasted into a statement.
 */

/** `?, ?, ?` for as many values as given (none gives an empty list, which matches nothing), to put inside `IN (...)`. Pass the same values to `.all()` / `.run()`. */
export function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/** `'a', 'b'` for a fixed list written in code (state names and the like). Anything else is refused. */
export function literals(names: readonly string[]): string {
  for (const name of names) {
    if (!/^[a-z_]+$/.test(name)) {
      throw new Error(`Not a plain name for an SQL list: ${name}`);
    }
  }

  return names.map((name) => `'${name}'`).join(", ");
}

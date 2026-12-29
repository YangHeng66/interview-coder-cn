/**
 * Main process defaults (.env values, stored API keys) for the fields the user left empty.
 * `false` and `0` are choices the user made, not blanks.
 */
export function getBlankSettings<T extends object>(defaults: T, current: Partial<T>): Partial<T> {
  return Object.fromEntries(
    Object.entries(defaults).filter(([key, value]) => {
      const own = current[key as keyof T]
      return value && (own === undefined || own === '')
    })
  ) as Partial<T>
}

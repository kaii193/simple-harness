export function displayName(name: string, names: readonly string[]): string {
  const [provider = name, key] = name.split("#");
  const hasOneKey = names.filter((other) => other.split("#")[0] === provider).length === 1;
  return hasOneKey || !key ? provider : `${provider} (key ${key})`;
}

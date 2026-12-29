// O mesmo que `to_block` em core/src/sites.rs, para avisar antes de enviar.
const SHARED = ['com', 'net', 'org', 'gov', 'edu', 'mil', 'co', 'ac', 'or', 'ne', 'go', 'ind', 'adv', 'blog'];

/** Endereço a bloquear, com tudo que há dentro dele. null: não é um site, ou é metade da internet ("com.br"). */
export function toBlock(text: string): string | null {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return null;
  let host: string;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : 'http://' + typed);
    if (!/^https?:$/.test(url.protocol)) return null;
    host = url.hostname.replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return null;
  }
  const parts = host.split('.');
  if (parts.length < 2 || !/^[a-z0-9.-]+$/.test(host)) return null;
  return parts.length === 2 && parts[1]!.length === 2 && SHARED.includes(parts[0]!) ? null : host;
}

/** O endereço da lista que segura este site: ele mesmo ou um acima dele. */
export const blockedBy = (site: string, blocked: string[]): string | undefined => {
  const host = toBlock(site) ?? site;
  return blocked.find((b) => host === b || host.endsWith('.' + b));
};

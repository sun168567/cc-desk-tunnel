import type { ServiceIdentity } from '@cc-desk-tunnel/protocol';

// The mark a service is shown by: the one the user chose, or the first letter of its name. Without an identity, a
// grey one from the connection's label, where several connections need telling apart.
export const markOf = (identity: ServiceIdentity | undefined | null, label = '') =>
  identity?.mark ??
  Array.from(new Intl.Segmenter().segment((identity?.name ?? label).trim()), (part) => part.segment)
    .slice(0, 1)
    .join('')
    .toUpperCase();

// A letter or two on the identity's colour, an emoji on its pale shade (see `.identity-*` in style.css).
export function IdentityMark({
  identity,
  label,
  className = '',
}: {
  identity?: ServiceIdentity | null;
  label?: string;
  className?: string;
}) {
  const mark = markOf(identity, label);
  const pictured = /\p{Extended_Pictographic}/u.test(mark);
  return (
    <span
      className={`identity-mark identity-${identity?.color ?? 'none'}${pictured ? ' pictured' : ''} ${className}`}
      aria-hidden="true"
    >
      {mark}
    </span>
  );
}

import { Globe } from 'lucide-react';
import { hostOf } from './browser.ts';

// A page's own picture, or the first letter of its site on a tint of its own.
export default function Favicon({ tab }: { tab: { favicon?: string | null; url: string } }) {
  if (tab.favicon) return <img className="browser-favicon" src={tab.favicon} alt="" />;
  const host = hostOf(tab.url).replace(/^www\./, '');
  if (!tab.url || !host) return <Globe className="browser-favicon" />;
  let hue = 0;
  for (const letter of host) hue = (hue * 31 + letter.charCodeAt(0)) % 360;
  return (
    <span className="browser-favicon letter" style={{ background: `hsl(${hue} 42% 46%)` }}>
      {host[0]!.toUpperCase()}
    </span>
  );
}

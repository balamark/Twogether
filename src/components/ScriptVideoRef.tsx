import { Clapperboard, ExternalLink } from 'lucide-react';
import { tr } from '../i18n/tr';

interface ScriptVideoRefProps {
  /** 番號 of the video the script is based on, e.g. JUR-925. */
  productCode?: string | null;
  /** http(s) trailer link; opened in a new tab, never embedded. */
  trailerUrl?: string | null;
  className?: string;
}

// Only http(s) links are rendered as clickable — the server already rejects
// anything else, this guards rows written before that check existed.
function safeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** 番號 + 觀看預告片 row shown on a script's detail view. Renders nothing when both are empty. */
export default function ScriptVideoRef({ productCode, trailerUrl, className = '' }: ScriptVideoRefProps) {
  const href = safeHttpUrl(trailerUrl);
  const code = productCode?.trim();
  if (!code && !href) return null;
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`} data-testid="script-video-ref">
      {code && (
        <span
          className="inline-flex items-center gap-1 font-body text-xs text-petal-ink-soft bg-petal-cream-2 border border-petal-rule-soft px-2 py-0.5 rounded-full"
          data-testid="script-product-code"
        >
          <Clapperboard className="w-3 h-3" strokeWidth={1.5} aria-hidden="true" />
          {tr('番號', 'Code')} {code}
        </span>
      )}
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer nofollow"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1 font-body text-xs font-medium text-petal-rose-deep hover:text-pink-700 underline underline-offset-2"
          data-testid="script-trailer-link"
        >
          {tr('觀看預告片', 'Watch trailer')}
          <ExternalLink className="w-3 h-3" strokeWidth={1.5} aria-hidden="true" />
        </a>
      )}
    </div>
  );
}

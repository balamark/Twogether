import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Check } from 'lucide-react';

// A bottom-tab section's switcher: one sticky title row ("對話 / 說開一件事 ⌄")
// that names where you are and folds the section's sibling destinations into a
// dropdown. Shared by the 對話 family (TalkSwitcher) and the 我們 family
// (UsSwitcher), so the two tabs behave the same way.
//
// App opens the menu from the bottom tab bar by setting `openRequest`; the
// switcher opens and calls `onOpenRequestConsumed` so the request fires once.

export interface SectionDestination {
  key: string;
  label: string;
  hint: string;
  testId: string;
  Icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}

interface SectionSwitcherProps {
  /** Section name shown before the slash, e.g. 對話 / 我們. */
  section: string;
  destinations: SectionDestination[];
  /** The destination currently on screen — one of destinations' keys. */
  current: string;
  onNavigate: (view: string) => void;
  /** Set by App when the section's bottom tab is tapped: opens the menu. */
  openRequest?: boolean;
  onOpenRequestConsumed?: () => void;
  /** Prefix for the switcher's own test ids (`${p}`, `${p}-toggle`, `${p}-menu`). */
  testIdPrefix: string;
}

const SectionSwitcher: React.FC<SectionSwitcherProps> = ({
  section,
  destinations,
  current,
  onNavigate,
  openRequest = false,
  onOpenRequestConsumed,
  testIdPrefix,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const active = destinations.find((d) => d.key === current) ?? destinations[0];

  useEffect(() => {
    if (!openRequest) return;
    setOpen(true);
    onOpenRequestConsumed?.();
  }, [openRequest, onOpenRequestConsumed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown, { passive: true });
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="sticky top-0 z-30 bg-petal-cream/95 backdrop-blur-sm border-b border-petal-rule mb-6"
      data-testid={testIdPrefix}
    >
      <div className="relative max-w-4xl mx-auto px-1 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="listbox"
          aria-expanded={open}
          data-testid={`${testIdPrefix}-toggle`}
          className="inline-flex items-center gap-2 px-3 py-1.5 -ml-1 rounded-full hover:bg-petal-cream-2 transition-colors"
        >
          <span className="font-body text-xs text-petal-muted">{section}</span>
          <span className="text-petal-rule" aria-hidden>/</span>
          <span className="font-display text-base font-medium tracking-tight text-petal-ink">{active.label}</span>
          <ChevronDown
            className={`w-4 h-4 text-petal-ink-soft transition-transform ${open ? 'rotate-180' : ''}`}
            strokeWidth={1.5}
          />
        </button>

        {open && (
          <div
            role="listbox"
            aria-label={section}
            data-testid={`${testIdPrefix}-menu`}
            className="absolute left-0 top-full mt-1 w-[min(20rem,calc(100vw-2rem))] bg-petal-cream border border-petal-rule rounded-md shadow-petal p-1.5 z-40"
          >
            {destinations.map((d) => {
              const selected = d.key === active.key;
              return (
                <button
                  key={d.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-testid={d.testId}
                  onClick={() => {
                    setOpen(false);
                    if (!selected) onNavigate(d.key);
                  }}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-left transition-colors ${
                    selected ? 'bg-petal-cream-2' : 'hover:bg-petal-cream-2'
                  }`}
                >
                  <d.Icon className="w-4 h-4 text-petal-rose-deep shrink-0" strokeWidth={1.5} />
                  <span className="flex-1 min-w-0">
                    <span className="block font-body text-sm font-medium text-petal-ink">{d.label}</span>
                    <span className="block font-body text-xs text-petal-muted truncate">{d.hint}</span>
                  </span>
                  {selected && <Check className="w-4 h-4 text-petal-ink shrink-0" strokeWidth={1.75} />}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export default SectionSwitcher;

import { Upload } from 'lucide-react';
import type { ActiveTab } from '../types/ingestion';

interface TopNavProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  dlqCount: number;
  onQuickIngestClick: () => void;
}

const NAV_ITEMS: ReadonlyArray<{ id: ActiveTab; label: string }> = [
  { id: 'pipeline', label: 'Live Pipeline' },
  { id: 'dlq', label: 'Dead-Letter Queue' },
  { id: 'telemetry', label: 'Audit & Telemetry' },
  { id: 'architecture', label: 'Architecture Specs' },
];

export function TopNav({
  activeTab,
  onSelectTab,
  dlqCount,
  onQuickIngestClick,
}: TopNavProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-[#1E293B] bg-[#050816]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-8 px-6">
        {/* Zone 1: Brand wordmark */}
        <button
          type="button"
          onClick={() => onSelectTab('pipeline')}
          className="flex items-center gap-2.5 text-left whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] rounded"
        >
          <svg
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <rect
              x="2"
              y="2"
              width="20"
              height="20"
              rx="4"
              stroke="#38BDF8"
              strokeWidth="1.75"
              fill="#0B1120"
            />
            <path
              d="M7 9.5L10.5 14.5L17 7.5"
              stroke="#10B981"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M7 16.5H17"
              stroke="#38BDF8"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeOpacity="0.65"
            />
          </svg>
          <span className="text-[15px] font-semibold tracking-tight text-slate-100">
            VeriFlow AI
          </span>
        </button>

        {/* Zone 2: 4 primary navigation tabs */}
        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-6 overflow-x-auto no-scrollbar"
        >
          {NAV_ITEMS.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`relative flex h-16 items-center gap-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:text-[#38BDF8] ${
                  isActive
                    ? 'text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>{item.label}</span>
                {item.id === 'dlq' && dlqCount > 0 && (
                  <span className="font-mono text-xs font-semibold tabular-nums text-[#F43F5E]">
                    ({dlqCount})
                  </span>
                )}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-[2px] bg-[#38BDF8]"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary CTA */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={onQuickIngestClick}
            className="inline-flex items-center gap-2 rounded-md border border-[#38BDF8]/50 bg-[#38BDF8]/10 px-4 py-2 text-xs font-semibold text-[#38BDF8] transition-colors hover:bg-[#38BDF8]/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] whitespace-nowrap shrink-0"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Ingest Document</span>
          </button>
        </div>
      </div>
    </header>
  );
}

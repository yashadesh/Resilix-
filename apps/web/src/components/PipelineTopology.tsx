import type { ApiMetricsSummary } from '../lib/api.ts';
import { Card, CardContent, CardHeader } from './ui/primitives.tsx';

interface PipelineTopologyProps {
  metrics: ApiMetricsSummary | undefined;
  isLoading: boolean;
}

export function PipelineTopology({ metrics, isLoading }: PipelineTopologyProps) {
  const counts = metrics?.status_counts;
  const total = metrics?.total_events ?? 0;
  const queued = counts?.QUEUED ?? 0;
  const validating = counts?.VALIDATING ?? 0;
  const processing = counts?.PROCESSING ?? 0;
  const healing = counts?.HEALING ?? 0;
  const succeeded = counts?.SUCCEEDED ?? 0;
  const dlqExhausted = counts?.DLQ_EXHAUSTED ?? 0;
  const quarantined = counts?.QUARANTINED ?? 0;
  const dlqTotal = dlqExhausted + quarantined;
  const activeFlow = total > 0;

  return (
    <Card>
      <CardHeader>
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Pipeline Topology &amp; State Flow
          </h2>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Live state counts derived directly from PostgreSQL ingestion ledger
          </p>
        </div>
        <div className="flex items-center gap-4 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
          <span className="text-blue-600 dark:text-[#3B82F6]">Ingest / Active</span>
          <span className="text-amber-600 dark:text-amber-400">Self-Healing</span>
          <span className="text-emerald-600 dark:text-emerald-400">Committed</span>
          <span className="text-rose-600 dark:text-rose-400">DLQ / Quarantined</span>
        </div>
      </CardHeader>

      <CardContent className="p-4">
        <div className="overflow-x-auto rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] p-4">
          <svg
            viewBox="0 0 920 258"
            className="h-auto w-full min-w-[720px]"
            role="img"
            aria-label="RESILIX animated pipeline topology showing real-time event counts across states"
          >
            <defs>
              <marker id="rel-arrow-blue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#3B82F6" />
              </marker>
              <marker id="rel-arrow-violet" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#8B5CF6" />
              </marker>
              <marker id="rel-arrow-amber" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#F59E0B" />
              </marker>
              <marker id="rel-arrow-emerald" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#10B981" />
              </marker>
              <marker id="rel-arrow-rose" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#F43F5E" />
              </marker>
            </defs>

            {/* Primary Flow Edges */}
            {/* INGEST -> VALIDATE */}
            <path
              d="M 148 76 L 194 76"
              stroke="#3B82F6"
              strokeWidth="1.75"
              fill="none"
              className={activeFlow ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-blue)"
            />

            {/* VALIDATE -> QUEUE */}
            <path
              d="M 332 76 L 378 76"
              stroke="#8B5CF6"
              strokeWidth="1.75"
              fill="none"
              className={activeFlow ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-violet)"
            />

            {/* QUEUE -> PROCESS / HEAL */}
            <path
              d="M 516 76 L 562 76"
              stroke="#3B82F6"
              strokeWidth="1.75"
              fill="none"
              className={activeFlow ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-blue)"
            />

            {/* PROCESS -> COMMIT (SUCCEEDED) */}
            <path
              d="M 708 76 L 754 76"
              stroke="#10B981"
              strokeWidth="1.85"
              fill="none"
              className={succeeded > 0 ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-emerald)"
            />

            {/* PROCESS -> HEAL LOOP */}
            <path
              d="M 635 106 L 635 148"
              stroke="#F59E0B"
              strokeWidth="1.6"
              fill="none"
              className={healing > 0 || (metrics?.healing_attempted_count ?? 0) > 0 ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-amber)"
            />
            <path
              d="M 596 152 L 596 110"
              stroke="#10B981"
              strokeWidth="1.35"
              strokeDasharray="3 3"
              fill="none"
              markerEnd="url(#rel-arrow-emerald)"
            />

            {/* VALIDATE -> DLQ/QUARANTINE (Permanent Bypass routed cleanly below SELF-HEAL) */}
            <path
              d="M 263 106 L 263 238 L 831 238 L 831 214"
              stroke="#F43F5E"
              strokeWidth="1.5"
              fill="none"
              className={quarantined > 0 ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-rose)"
            />
            <text
              x="415"
              y="228"
              textAnchor="middle"
              fill="#F43F5E"
              fontSize="10"
              fontFamily="JetBrains Mono, monospace"
            >
              Permanent Failure Bypass (0 Retries)
            </text>

            {/* HEAL -> DLQ (Max Retries Exhausted) */}
            <path
              d="M 708 181 L 754 181"
              stroke="#F43F5E"
              strokeWidth="1.5"
              fill="none"
              className={dlqExhausted > 0 ? 'animate-flow-edge' : ''}
              markerEnd="url(#rel-arrow-rose)"
            />

            {/* Nodes */}
            {/* 1. INGEST */}
            <g>
              <rect
                x="14"
                y="46"
                width="134"
                height="60"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-[#3B82F6]"
                strokeWidth="1.4"
              />
              <text x="26" y="68" fill="#3B82F6" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                INGEST
              </text>
              <text x="26" y="88" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading ? '...' : `${total} total`}
              </text>
            </g>

            {/* 2. VALIDATE */}
            <g>
              <rect
                x="198"
                y="46"
                width="134"
                height="60"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-[#8B5CF6]"
                strokeWidth="1.4"
              />
              <text x="210" y="68" fill="#8B5CF6" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                VALIDATE
              </text>
              <text x="210" y="88" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading ? '...' : `${validating} active`}
              </text>
            </g>

            {/* 3. QUEUE */}
            <g>
              <rect
                x="382"
                y="46"
                width="134"
                height="60"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-slate-400 dark:stroke-slate-600"
                strokeWidth="1.3"
              />
              <text x="394" y="68" className="fill-slate-700 dark:fill-slate-200" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                QUEUE
              </text>
              <text x="394" y="88" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading ? '...' : `${queued} queued`}
              </text>
            </g>

            {/* 4. PROCESS */}
            <g>
              <rect
                x="566"
                y="46"
                width="142"
                height="60"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-[#3B82F6]"
                strokeWidth="1.4"
              />
              <text x="578" y="68" fill="#3B82F6" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                PROCESS
              </text>
              <text x="578" y="88" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading ? '...' : `${processing} running`}
              </text>
            </g>

            {/* 5. HEAL */}
            <g>
              <rect
                x="566"
                y="152"
                width="142"
                height="58"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-[#F59E0B]"
                strokeWidth="1.4"
              />
              <text x="578" y="174" fill="#F59E0B" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                SELF-HEAL
              </text>
              <text x="578" y="193" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading
                  ? '...'
                  : `${metrics?.healed_succeeded_count ?? 0} healed · ${healing} live`}
              </text>
            </g>

            {/* 6. COMMIT (SUCCEEDED) */}
            <g>
              <rect
                x="758"
                y="46"
                width="146"
                height="60"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-[#10B981]"
                strokeWidth="1.6"
              />
              <text x="770" y="68" fill="#10B981" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                COMMIT
              </text>
              <text x="770" y="88" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading ? '...' : `${succeeded} succeeded`}
              </text>
            </g>

            {/* 7. DLQ / QUARANTINE */}
            <g>
              <rect
                x="758"
                y="152"
                width="146"
                height="58"
                rx="7"
                className="fill-white dark:fill-[#0D1322] stroke-[#F43F5E]"
                strokeWidth="1.5"
              />
              <text x="770" y="174" fill="#F43F5E" fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                DLQ / QUAR.
              </text>
              <text x="770" y="193" className="fill-slate-600 dark:fill-slate-300" fontSize="11" fontFamily="JetBrains Mono, monospace">
                {isLoading ? '...' : `${metrics?.dlq_depth ?? 0} open · ${dlqTotal} total`}
              </text>
            </g>
          </svg>
        </div>
      </CardContent>
    </Card>
  );
}

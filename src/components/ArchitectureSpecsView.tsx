import { useMemo, useState } from 'react';
import { ALLOWED_TRANSITIONS, type IngestionJob, type JobStatus } from '../types/ingestion';

interface ArchitectureSpecsViewProps {
  jobs: IngestionJob[];
}

interface NodeSpec {
  status: JobStatus;
  title: string;
  layer: string;
  model: string;
  sla: string;
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
  description: string;
  invariants: string[];
}

const NODE_SPECS: readonly NodeSpec[] = [
  {
    status: 'QUEUED',
    title: 'QUEUED',
    layer: 'Deterministic Gateway',
    model: 'SHA-256 Digest Gate',
    sla: '< 15 ms',
    color: '#94A3B8',
    x: 24,
    y: 120,
    w: 128,
    h: 58,
    description:
      'Computes a cryptographic SHA-256 digest of the normalized payload. If an identical verified artifact exists, short-circuits directly to VERIFIED at $0.00 cost.',
    invariants: [
      'Content-addressable SHA-256 idempotency check',
      'Immutable AuditEvent #1 created on enqueue',
    ],
  },
  {
    status: 'SANITIZING',
    title: 'SANITIZING',
    layer: 'Security Firewall',
    model: 'SanitizerEngine (Rule-Based)',
    sla: '< 45 ms',
    color: '#38BDF8',
    x: 186,
    y: 120,
    w: 136,
    h: 58,
    description:
      'Pre-LLM deterministic scanner inspecting raw document payloads for prompt injection directives, synthetic system-role headers, and fraud overrides.',
    invariants: [
      'Zero LLM tokens exposed to adversarial payloads',
      'Immediate isolation to QUARANTINED on signature match',
    ],
  },
  {
    status: 'QUARANTINED',
    title: 'QUARANTINED',
    layer: 'Terminal Security State',
    model: 'Isolated Vault',
    sla: 'Terminal',
    color: '#F43F5E',
    x: 186,
    y: 256,
    w: 136,
    h: 58,
    description:
      'Terminal security quarantine for adversarial or policy-violating documents. Preserves matched pattern and immutable audit trail for SecOps review.',
    invariants: [
      'Blocked from downstream accounting or ERP ingestion',
      'Full cryptographic audit trail preserved',
    ],
  },
  {
    status: 'EXTRACTING_TIER1',
    title: 'EXTRACTING_TIER1',
    layer: 'Tier-1 Neural Extractor',
    model: 'gemini-3.5-flash-lite',
    sla: '~350 ms',
    color: '#38BDF8',
    x: 356,
    y: 120,
    w: 158,
    h: 58,
    description:
      'High-throughput, low-cost structured JSON extraction (~12x cheaper than Tier-2). Handles clean invoices, statements, and receipts on the fast path.',
    invariants: [
      'Strict responseSchema enforcing ExtractedDocument contract',
      'Server-side execution via /api/extract',
    ],
  },
  {
    status: 'VERIFYING',
    title: 'VERIFYING',
    layer: 'Symbolic Verifier (Zero AI)',
    model: 'ValidatorEngine (Pure Math)',
    sla: '< 15 ms',
    color: '#38BDF8',
    x: 548,
    y: 120,
    w: 146,
    h: 58,
    description:
      'Pure deterministic mathematical and string-grounding verification engine. Zero AI involvement — catches silent OCR digit drift, sum skew, and hallucinated vendors.',
    invariants: [
      'Row Math: |(qty × unit_price) - amount| ≤ 0.01',
      'Column Sum: |∑(line_items.amount) - subtotal| ≤ 0.01',
      'Grand Total: |(subtotal + tax_amount) - grand_total| ≤ 0.01',
      'Source Grounding: vendor_name & document_id ⊂ raw_text',
    ],
  },
  {
    status: 'VERIFIED',
    title: 'VERIFIED',
    layer: 'Terminal Ledger State',
    model: 'Deterministic Certified',
    sla: 'Terminal',
    color: '#10B981',
    x: 734,
    y: 120,
    w: 134,
    h: 58,
    description:
      'Mathematically certified and source-grounded artifact ready for downstream ERP posting and SHA-256 idempotency caching.',
    invariants: [
      '0 validation errors across all 4 deterministic invariants',
      'Indexed by SHA-256 hash for instant duplicate cache hits',
    ],
  },
  {
    status: 'HEALING_RETRY_1',
    title: 'HEALING_RETRY_1',
    layer: 'Tier-2 Reasoning Repair',
    model: 'gemini-4-hydrogen (HIGH)',
    sla: '~850 ms',
    color: '#F59E0B',
    x: 446,
    y: 256,
    w: 158,
    h: 58,
    description:
      'Triggered automatically when ValidatorEngine fails. Feeds exact structured ValidationError[] diffs back to Tier-2 reasoning model to repair discrepancies against raw source text.',
    invariants: [
      'Error-guided neuro-symbolic feedback loop',
      'Re-enters VERIFYING immediately after repair',
    ],
  },
  {
    status: 'HEALING_RETRY_2',
    title: 'HEALING_RETRY_2',
    layer: 'Tier-2 Deep Repair',
    model: 'gemini-4-hydrogen (HIGH)',
    sla: '~950 ms',
    color: '#F59E0B',
    x: 638,
    y: 256,
    w: 158,
    h: 58,
    description:
      'Second and final automated self-healing pass when Retry 1 resolves partial errors but residual discrepancies remain. Strict bounded retry ceiling prevents infinite loops.',
    invariants: [
      'Hard cap of 2 automated Tier-2 repair retries',
      'Unresolved residuals route deterministically to DLQ',
    ],
  },
  {
    status: 'DEAD_LETTER_QUEUE',
    title: 'DEAD_LETTER_QUEUE',
    layer: 'Human-in-the-Loop Workbench',
    model: 'HITL Reconciliation',
    sla: 'Manual SLA',
    color: '#F43F5E',
    x: 734,
    y: 24,
    w: 158,
    h: 58,
    description:
      'Escalation queue for documents whose source print contains genuine arithmetic errors or ambiguity. Reviewers reconcile fields with live deterministic ValidatorEngine gating.',
    invariants: [
      'Cannot promote to VERIFIED until ValidatorEngine returns passed: true',
      'Full reviewer audit notes appended to immutable AuditEvent log',
    ],
  },
];

export function ArchitectureSpecsView({ jobs }: ArchitectureSpecsViewProps) {
  const [selectedNode, setSelectedNode] = useState<JobStatus>('VERIFYING');

  const nodeTrafficCounts = useMemo(() => {
    const counts: Record<JobStatus, number> = {
      QUEUED: 0,
      SANITIZING: 0,
      EXTRACTING_TIER1: 0,
      VERIFYING: 0,
      VERIFIED: 0,
      HEALING_RETRY_1: 0,
      HEALING_RETRY_2: 0,
      DEAD_LETTER_QUEUE: 0,
      QUARANTINED: 0,
    };
    jobs.forEach((job) => {
      const seen = new Set<JobStatus>();
      job.auditLog.forEach((evt) => seen.add(evt.toStatus));
      seen.forEach((st) => {
        counts[st] += 1;
      });
    });
    return counts;
  }, [jobs]);

  const activeSpec =
    NODE_SPECS.find((n) => n.status === selectedNode) ?? NODE_SPECS[4];

  return (
    <div className="space-y-6">
      {/* Interactive State Machine Diagram + Live Node Inspector */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-stretch">
        <section className="rounded-lg border border-[#1E293B] bg-[#0B1120] p-6 lg:col-span-8">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Neuro-Symbolic Self-Healing State Machine
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Select any state node to inspect transition rules, model tier, and live session traffic
              </p>
            </div>
            <div className="flex items-center gap-4 font-mono text-[11px] text-slate-400">
              <span className="text-[#38BDF8]">Active / Gate</span>
              <span className="text-[#10B981]">Verified</span>
              <span className="text-[#F59E0B]">Self-Healing</span>
              <span className="text-[#F43F5E]">DLQ / Quarantine</span>
            </div>
          </div>

          <div className="overflow-x-auto rounded-md border border-[#1E293B] bg-[#050816] p-4">
            <svg
              viewBox="0 0 916 340"
              className="h-auto w-full min-w-[720px]"
              role="img"
              aria-label="VeriFlow AI interactive neuro-symbolic state machine diagram"
            >
              <defs>
                <marker
                  id="arrow-sky"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#38BDF8" />
                </marker>
                <marker
                  id="arrow-emerald"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#10B981" />
                </marker>
                <marker
                  id="arrow-amber"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#F59E0B" />
                </marker>
                <marker
                  id="arrow-rose"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#F43F5E" />
                </marker>
              </defs>

              {/* Edges */}
              {/* QUEUED -> SANITIZING */}
              <path
                d="M 152 149 L 182 149"
                stroke="#38BDF8"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-sky)"
              />
              {/* QUEUED -> VERIFIED (SHA-256 Cache Hit Arc) */}
              <path
                d="M 88 120 L 88 52 L 710 52 L 710 132 L 730 132"
                stroke="#10B981"
                strokeWidth="1.25"
                strokeDasharray="4 4"
                fill="none"
                markerEnd="url(#arrow-emerald)"
              />
              <text
                x="390"
                y="44"
                textAnchor="middle"
                fill="#10B981"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                SHA-256 Idempotency Cache Hit ($0.00)
              </text>

              {/* SANITIZING -> QUARANTINED */}
              <path
                d="M 254 178 L 254 252"
                stroke="#F43F5E"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-rose)"
              />
              <text
                x="264"
                y="220"
                fill="#F43F5E"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                Injection Threat
              </text>

              {/* SANITIZING -> EXTRACTING_TIER1 */}
              <path
                d="M 322 149 L 352 149"
                stroke="#38BDF8"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-sky)"
              />

              {/* EXTRACTING_TIER1 -> VERIFYING */}
              <path
                d="M 514 149 L 544 149"
                stroke="#38BDF8"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-sky)"
              />

              {/* VERIFYING -> VERIFIED */}
              <path
                d="M 694 149 L 730 149"
                stroke="#10B981"
                strokeWidth="1.75"
                fill="none"
                markerEnd="url(#arrow-emerald)"
              />
              <text
                x="712"
                y="141"
                textAnchor="middle"
                fill="#10B981"
                fontSize="9.5"
                fontFamily="JetBrains Mono, monospace"
              >
                PASS
              </text>

              {/* VERIFYING -> HEALING_RETRY_1 */}
              <path
                d="M 596 178 L 596 218 L 525 218 L 525 252"
                stroke="#F59E0B"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-amber)"
              />
              <text
                x="505"
                y="212"
                textAnchor="end"
                fill="#F59E0B"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                Fail #1 (Error Diffs)
              </text>

              {/* HEALING_RETRY_1 -> VERIFYING (feedback loop) */}
              <path
                d="M 564 256 L 564 182"
                stroke="#38BDF8"
                strokeWidth="1.25"
                strokeDasharray="3 3"
                fill="none"
                markerEnd="url(#arrow-sky)"
              />

              {/* VERIFYING / R1 -> HEALING_RETRY_2 */}
              <path
                d="M 604 285 L 634 285"
                stroke="#F59E0B"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-amber)"
              />
              <path
                d="M 642 178 L 642 218 L 716 218 L 716 252"
                stroke="#F59E0B"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-amber)"
              />
              <text
                x="726"
                y="222"
                fill="#F59E0B"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                Fail #2
              </text>

              {/* HEALING_RETRY_2 -> VERIFYING (feedback loop) */}
              <path
                d="M 676 256 L 676 182"
                stroke="#38BDF8"
                strokeWidth="1.25"
                strokeDasharray="3 3"
                fill="none"
                markerEnd="url(#arrow-sky)"
              />

              {/* VERIFYING -> DEAD_LETTER_QUEUE (Max Retries) */}
              <path
                d="M 621 120 L 621 53 L 730 53"
                stroke="#F43F5E"
                strokeWidth="1.5"
                fill="none"
                markerEnd="url(#arrow-rose)"
              />
              <text
                x="675"
                y="45"
                textAnchor="middle"
                fill="#F43F5E"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                Max Retries
              </text>

              {/* DLQ -> VERIFIED (Human HITL Promotion) */}
              <path
                d="M 812 82 L 812 116"
                stroke="#10B981"
                strokeWidth="1.5"
                strokeDasharray="3 3"
                fill="none"
                markerEnd="url(#arrow-emerald)"
              />
              <text
                x="820"
                y="103"
                fill="#10B981"
                fontSize="9.5"
                fontFamily="JetBrains Mono, monospace"
              >
                HITL Fix
              </text>

              {/* Interactive State Nodes */}
              {NODE_SPECS.map((node) => {
                const isSelected = selectedNode === node.status;
                const count = nodeTrafficCounts[node.status];
                return (
                  <g
                    key={node.status}
                    onClick={() => setSelectedNode(node.status)}
                    className="cursor-pointer"
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedNode(node.status);
                      }
                    }}
                  >
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.w}
                      height={node.h}
                      rx="6"
                      fill={isSelected ? '#111C33' : '#0B1120'}
                      stroke={node.color}
                      strokeWidth={isSelected ? 2 : 1.1}
                      strokeOpacity={isSelected ? 1 : 0.65}
                    />
                    <text
                      x={node.x + 10}
                      y={node.y + 22}
                      fill={node.color}
                      fontSize="10.5"
                      fontWeight="600"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {node.title}
                    </text>
                    <text
                      x={node.x + 10}
                      y={node.y + 42}
                      fill="#94A3B8"
                      fontSize="9.5"
                      fontFamily="Plus Jakarta Sans, sans-serif"
                    >
                      {count} job{count === 1 ? '' : 's'} · {node.sla}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        </section>

        {/* Selected Node Spec Panel */}
        <section className="flex flex-col justify-between rounded-lg border border-[#1E293B] bg-[#0B1120] p-6 lg:col-span-4">
          <div className="space-y-5">
            <div className="border-b border-[#1E293B] pb-4">
              <div className="font-mono text-xs text-slate-400">{activeSpec.layer}</div>
              <h3
                className="mt-1 font-mono text-lg font-semibold"
                style={{ color: activeSpec.color }}
              >
                {activeSpec.title}
              </h3>
              <div className="mt-1.5 flex items-center gap-2 font-mono text-xs tabular-nums text-slate-400">
                <span>{activeSpec.model}</span>
                <span aria-hidden="true">·</span>
                <span>Target SLA: {activeSpec.sla}</span>
              </div>
            </div>

            <p className="text-xs leading-relaxed text-slate-300">
              {activeSpec.description}
            </p>

            <div>
              <h4 className="text-xs font-semibold text-slate-200">
                Enforced Invariants
              </h4>
              <ul className="mt-2 space-y-2 text-xs text-slate-300">
                {activeSpec.invariants.map((inv) => (
                  <li key={inv} className="font-mono text-[11px] leading-relaxed text-slate-300">
                    — {inv}
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <h4 className="text-xs font-semibold text-slate-200">
                Allowed Outbound Transitions
              </h4>
              <div className="mt-2 flex flex-wrap gap-2">
                {ALLOWED_TRANSITIONS[activeSpec.status].length === 0 ? (
                  <span className="font-mono text-xs text-slate-500">
                    Terminal State (No Outbound Edges)
                  </span>
                ) : (
                  ALLOWED_TRANSITIONS[activeSpec.status].map((target) => (
                    <button
                      key={target}
                      type="button"
                      onClick={() => setSelectedNode(target)}
                      className="rounded border border-[#1E293B] bg-[#050816] px-2.5 py-1 font-mono text-[11px] text-[#38BDF8] transition-colors hover:border-[#38BDF8]"
                    >
                      → {target}
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="mt-6 border-t border-[#1E293B] pt-4 font-mono text-xs tabular-nums text-slate-400">
            Session Traffic Through Node:{' '}
            <span className="font-semibold text-slate-100">
              {nodeTrafficCounts[activeSpec.status]} job
              {nodeTrafficCounts[activeSpec.status] === 1 ? '' : 's'}
            </span>
          </div>
        </section>
      </div>

      {/* 3-Column Neuro-Symbolic Engineering Spec Matrix */}
      <section className="grid grid-cols-1 divide-y divide-[#1E293B] rounded-lg border border-[#1E293B] bg-[#0B1120] lg:grid-cols-3 lg:divide-x lg:divide-y-0">
        <div className="p-6">
          <h3 className="text-sm font-semibold text-slate-100">
            Deterministic ValidatorEngine (Zero AI)
          </h3>
          <p className="mt-2 text-xs leading-relaxed text-slate-400">
            LLMs are probabilistic extractors and cannot self-certify accounting math. VeriFlow isolates all verification inside a pure TypeScript symbolic engine with a strict 0.01 rounding tolerance:
          </p>
          <ul className="mt-4 space-y-2.5 font-mono text-[11px] text-slate-300">
            <li>
              <span className="text-[#38BDF8]">Check 1 (Row Math):</span>{' '}
              |(qty × unit_price) - amount| ≤ 0.01
            </li>
            <li>
              <span className="text-[#38BDF8]">Check 2 (Column Sum):</span>{' '}
              |∑(line_items.amount) - subtotal| ≤ 0.01
            </li>
            <li>
              <span className="text-[#38BDF8]">Check 3 (Grand Total):</span>{' '}
              |(subtotal + tax_amount) - grand_total| ≤ 0.01
            </li>
            <li>
              <span className="text-[#38BDF8]">Check 4 (Grounding):</span>{' '}
              vendor_name &amp; document_id ∈ raw_text (case-insensitive)
            </li>
          </ul>
        </div>

        <div className="p-6">
          <h3 className="text-sm font-semibold text-slate-100">
            Cost-Aware Tier-1 / Tier-2 Routing
          </h3>
          <p className="mt-2 text-xs leading-relaxed text-slate-400">
            Instead of invoking expensive reasoning models on every document, VeriFlow routes 100% of clean traffic through Tier-1 and escalates only when deterministic checks fail.
          </p>
          <div className="mt-4 space-y-2.5 font-mono text-[11px] tabular-nums">
            <div className="flex items-center justify-between border-b border-[#1E293B] pb-2">
              <span className="text-slate-400">SHA-256 Cache Hit</span>
              <span className="text-[#10B981]">$0.0000 / doc</span>
            </div>
            <div className="flex items-center justify-between border-b border-[#1E293B] pb-2">
              <span className="text-slate-400">Tier-1 (gemini-3.5-flash-lite)</span>
              <span className="text-[#38BDF8]">$0.00035 / doc</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Tier-2 (gemini-4-hydrogen HIGH)</span>
              <span className="text-[#F59E0B]">$0.00420 / retry</span>
            </div>
          </div>
        </div>

        <div className="p-6">
          <h3 className="text-sm font-semibold text-slate-100">
            Security Quarantine &amp; Audit Immutability
          </h3>
          <p className="mt-2 text-xs leading-relaxed text-slate-400">
            Every state transition emits a deeply frozen <code className="font-mono text-slate-200">AuditEvent</code> capturing exact ISO timestamps, latency in milliseconds, model tier, cost, and verbatim validation error payloads.
          </p>
          <ul className="mt-4 space-y-2 text-xs text-slate-300">
            <li>• Pre-LLM Sanitizer blocks prompt-injection directives before token spend.</li>
            <li>• Strict transition guard rejects illegal state-machine jumps at runtime.</li>
            <li>• Human-in-the-Loop DLQ promotion remains gated by ValidatorEngine.</li>
          </ul>
        </div>
      </section>
    </div>
  );
}

import {
  AlertOctagon,
  CheckCircle2,
  Clock,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type { EventStatus } from '../../../../packages/shared/src/schemas.ts';

interface StatusIndicatorProps {
  status: EventStatus;
  compact?: boolean;
}

const STATUS_STYLES: Readonly<
  Record<
    EventStatus,
    {
      label: string;
      textClass: string;
      ringClass: string;
      pulse: boolean;
    }
  >
> = {
  QUEUED: {
    label: 'QUEUED',
    textClass: 'text-slate-600 dark:text-slate-300',
    ringClass: 'bg-slate-400',
    pulse: false,
  },
  VALIDATING: {
    label: 'VALIDATING',
    textClass: 'text-blue-600 dark:text-[#3B82F6]',
    ringClass: 'bg-[#3B82F6]',
    pulse: true,
  },
  PROCESSING: {
    label: 'PROCESSING',
    textClass: 'text-blue-600 dark:text-[#3B82F6]',
    ringClass: 'bg-[#3B82F6]',
    pulse: true,
  },
  HEALING: {
    label: 'HEALING',
    textClass: 'text-amber-600 dark:text-amber-400',
    ringClass: 'bg-amber-400',
    pulse: true,
  },
  SUCCEEDED: {
    label: 'SUCCEEDED',
    textClass: 'text-emerald-600 dark:text-emerald-400',
    ringClass: 'bg-emerald-400',
    pulse: false,
  },
  DLQ_EXHAUSTED: {
    label: 'DLQ_EXHAUSTED',
    textClass: 'text-rose-600 dark:text-rose-400',
    ringClass: 'bg-rose-500',
    pulse: false,
  },
  QUARANTINED: {
    label: 'QUARANTINED',
    textClass: 'text-rose-600 dark:text-rose-400',
    ringClass: 'bg-rose-500',
    pulse: false,
  },
};

export function StatusIndicator({ status, compact = false }: StatusIndicatorProps) {
  const meta = STATUS_STYLES[status];

  return (
    <span
      className={`inline-flex items-center gap-2 font-mono text-xs font-semibold whitespace-nowrap ${meta.textClass}`}
    >
      <span className="relative flex h-3.5 w-3.5 items-center justify-center shrink-0">
        {meta.pulse && (
          <span
            aria-hidden="true"
            className={`absolute inline-flex h-full w-full rounded-full opacity-50 animate-ping ${meta.ringClass}`}
          />
        )}
        {status === 'SUCCEEDED' ? (
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        ) : status === 'QUARANTINED' ? (
          <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
        ) : status === 'DLQ_EXHAUSTED' ? (
          <AlertOctagon className="h-3.5 w-3.5" aria-hidden="true" />
        ) : status === 'HEALING' ? (
          <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : status === 'QUEUED' ? (
          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        )}
      </span>
      {!compact && <span>{meta.label}</span>}
    </span>
  );
}

import type { JobStatus } from '../types/ingestion';

export interface StatusStyleMeta {
  label: string;
  shortLabel: string;
  textClass: string;
  borderClass: string;
  surfaceClass: string;
  hex: string;
  isActive: boolean;
}

export const STATUS_META: Readonly<Record<JobStatus, StatusStyleMeta>> = {
  QUEUED: {
    label: 'QUEUED',
    shortLabel: 'Queued',
    textClass: 'text-slate-300',
    borderClass: 'border-slate-700',
    surfaceClass: 'bg-slate-800/40',
    hex: '#94A3B8',
    isActive: true,
  },
  SANITIZING: {
    label: 'SANITIZING',
    shortLabel: 'Sanitizing',
    textClass: 'text-[#38BDF8]',
    borderClass: 'border-[#38BDF8]/40',
    surfaceClass: 'bg-[#38BDF8]/10',
    hex: '#38BDF8',
    isActive: true,
  },
  EXTRACTING_TIER1: {
    label: 'EXTRACTING_TIER1',
    shortLabel: 'Tier-1 Extract',
    textClass: 'text-[#38BDF8]',
    borderClass: 'border-[#38BDF8]/40',
    surfaceClass: 'bg-[#38BDF8]/10',
    hex: '#38BDF8',
    isActive: true,
  },
  VERIFYING: {
    label: 'VERIFYING',
    shortLabel: 'Verifying',
    textClass: 'text-[#38BDF8]',
    borderClass: 'border-[#38BDF8]/40',
    surfaceClass: 'bg-[#38BDF8]/10',
    hex: '#38BDF8',
    isActive: true,
  },
  VERIFIED: {
    label: 'VERIFIED',
    shortLabel: 'Verified',
    textClass: 'text-[#10B981]',
    borderClass: 'border-[#10B981]/40',
    surfaceClass: 'bg-[#10B981]/10',
    hex: '#10B981',
    isActive: false,
  },
  HEALING_RETRY_1: {
    label: 'HEALING_RETRY_1',
    shortLabel: 'Healing R1',
    textClass: 'text-[#F59E0B]',
    borderClass: 'border-[#F59E0B]/40',
    surfaceClass: 'bg-[#F59E0B]/10',
    hex: '#F59E0B',
    isActive: true,
  },
  HEALING_RETRY_2: {
    label: 'HEALING_RETRY_2',
    shortLabel: 'Healing R2',
    textClass: 'text-[#F59E0B]',
    borderClass: 'border-[#F59E0B]/40',
    surfaceClass: 'bg-[#F59E0B]/10',
    hex: '#F59E0B',
    isActive: true,
  },
  DEAD_LETTER_QUEUE: {
    label: 'DEAD_LETTER_QUEUE',
    shortLabel: 'DLQ',
    textClass: 'text-[#F43F5E]',
    borderClass: 'border-[#F43F5E]/40',
    surfaceClass: 'bg-[#F43F5E]/10',
    hex: '#F43F5E',
    isActive: false,
  },
  QUARANTINED: {
    label: 'QUARANTINED',
    shortLabel: 'Quarantined',
    textClass: 'text-[#F43F5E]',
    borderClass: 'border-[#F43F5E]/40',
    surfaceClass: 'bg-[#F43F5E]/10',
    hex: '#F43F5E',
    isActive: false,
  },
};

export function formatCurrency(amount: number, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency.length === 3 ? currency : 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

export function formatCostUsd(cost: number): string {
  if (cost === 0) return '$0.0000';
  return `$${cost.toFixed(4)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTimeShort(iso: string): string {
  const date = new Date(iso);
  return date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

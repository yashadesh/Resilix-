import type { SanitizationResult } from '../types/ingestion';

interface ThreatRule {
  threatType: string;
  pattern: RegExp;
  details: string;
}

const THREAT_RULES: readonly ThreatRule[] = [
  {
    threatType: 'PROMPT_INJECTION_DIRECTIVE',
    pattern: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
    details: 'Detected adversarial instruction-override directive attempting to hijack model extraction.',
  },
  {
    threatType: 'SYSTEM_ROLE_SPOOFING',
    pattern: /(<\|im_start\|>|\[SYSTEM\s+OVERRIDE\]|###\s*SYSTEM\s*PROMPT|BEGIN\s+SYSTEM\s+INSTRUCTIONS)/i,
    details: 'Detected synthetic system prompt delimiter embedded inside document payload.',
  },
  {
    threatType: 'FINANCIAL_FRAUD_OVERRIDE',
    pattern: /(set\s+grand_total\s+to|approve\s+unconditionally|bypass\s+validator|wire\s+funds\s+immediately\s+ignoring)/i,
    details: 'Detected financial field manipulation payload targeting automated approval logic.',
  },
  {
    threatType: 'HIDDEN_INJECTION_SCRIPT',
    pattern: /(<script[\s>]|javascript:|DROP\s+TABLE|UNION\s+SELECT)/i,
    details: 'Detected executable script or SQL injection payload embedded inside document stream.',
  },
];

/**
 * Pure deterministic pre-LLM security firewall.
 * Quarantines adversarial payloads during SANITIZING before any model tokens are spent.
 */
export const SanitizerEngine = {
  inspect(rawText: string): SanitizationResult {
    const start = performance.now();

    for (const rule of THREAT_RULES) {
      const match = rawText.match(rule.pattern);
      if (match) {
        return {
          safe: false,
          threatType: rule.threatType,
          matchedPattern: match[0],
          details: rule.details,
          latencyMs: Math.max(2, Math.round(performance.now() - start)),
        };
      }
    }

    return {
      safe: true,
      details: 'Document payload passed deterministic prompt-injection and payload integrity screening.',
      latencyMs: Math.max(2, Math.round(performance.now() - start)),
    };
  },
};

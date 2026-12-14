interface ResilixBrandMarkProps {
  size?: number;
  className?: string;
}

/**
 * Abstract geometric brand mark for RESILIX representing system resilience,
 * continuous data flow, automated recovery loops, and distributed node links.
 */
export function ResilixBrandMark({ size = 26, className = '' }: ResilixBrandMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`.trim()}
    >
      <defs>
        <linearGradient
          id="resilix-mark-grad"
          x1="4"
          y1="4"
          x2="28"
          y2="28"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#3B82F6" />
          <stop offset="100%" stopColor="#8B5CF6" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="#0D1322" />
      <rect
        x="0.75"
        y="0.75"
        width="30.5"
        height="30.5"
        rx="7.25"
        stroke="url(#resilix-mark-grad)"
        strokeOpacity="0.6"
        strokeWidth="1.5"
      />
      <path
        d="M9 19.5C9 13.8 13.4 9.5 19 9.5C21.1 9.5 22.9 10.2 24.3 11.4"
        stroke="#3B82F6"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path
        d="M23 12.5C23 18.2 18.6 22.5 13 22.5C10.9 22.5 9.1 21.8 7.7 20.6"
        stroke="#8B5CF6"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <path
        d="M12.2 16H19.8"
        stroke="url(#resilix-mark-grad)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="9.2" cy="19.5" r="2.2" fill="#3B82F6" />
      <circle cx="22.8" cy="12.5" r="2.2" fill="#8B5CF6" />
      <circle cx="16" cy="16" r="2" fill="#F8FAFC" />
    </svg>
  );
}

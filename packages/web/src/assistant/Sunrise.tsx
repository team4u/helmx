import { useId } from 'react'

export function Sunrise() {
  const mist = useId()
  const dawn = useId()
  return (
    <svg className="assistant-sunrise" viewBox="0 0 300 113" aria-hidden="true">
      <defs>
        <linearGradient id={mist} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".38" /><stop offset="1" stopColor="var(--bg-elevated)" />
        </linearGradient>
        <linearGradient id={dawn} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="var(--assistant-sun)" /><stop offset="1" stopColor="var(--assistant-sun)" stopOpacity=".12" />
        </linearGradient>
      </defs>
      <circle cx="192" cy="46" r="29" fill={`url(#${dawn})`} />
      <g fill="none" stroke="currentColor" strokeLinecap="round">
        <path d="M65 41h50m6 0h8M14 67h68m126-40h46m4 0h7M215 56h61m5 0h14" opacity=".34" />
        <path d="M120 25l5 2 4-4m9-5 4 2 5-4" strokeWidth="1.5" />
      </g>
      <path d="M21 94Q60 91 100 69T168 58T228 66T298 72V112H20Z" fill={`url(#${mist})`} opacity=".65" />
      <path d="M18 94C78 93 123 53 161 60S231 90 299 68" stroke="currentColor" opacity=".62" strokeWidth="1.2" fill="none" />
      <path d="M0 95Q72 80 119 85T211 65T300 50V113H0Z" fill={`url(#${mist})`} opacity=".85" />
      <g stroke="currentColor" fill="none" opacity=".8">
        {Array.from({ length: 8 }, (_, i) => <path key={i} d={`M3 ${94 + i * 1.7}C72 ${75 + i * 3} 118 ${100 + i * 2} 173 ${79 + i * 3} S251 ${44 + i * 4} 301 ${54 + i * 4}`} opacity={.97 - i * .11} />)}
      </g>
      <g fill="currentColor" stroke="var(--bg-elevated)" strokeWidth="2">
        <circle cx="106" cy="85" r="4" /><circle cx="212" cy="63.4" r="4" /><circle cx="263" cy="51" r="4" />
      </g>
    </svg>
  )
}

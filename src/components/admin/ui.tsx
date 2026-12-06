import React, { useEffect, useRef, useState } from 'react';
import { TONES, type Tone } from './styles';

// Small building blocks shared by the admin tabs (Outreach, Jobs).

export const Chip: React.FC<{ tone: Tone; children: React.ReactNode; title?: string }> = ({ tone, children, title }) => (
  <span title={title} className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase whitespace-nowrap ${TONES[tone]}`}>
    {children}
  </span>
);

export const Segmented = <T extends string>({
  value,
  options,
  onChange,
  size = 'md',
}: {
  value: T;
  options: { id: T; label: React.ReactNode }[];
  onChange: (v: T) => void;
  size?: 'md' | 'sm';
}) => (
  <div role="tablist" className="inline-flex items-center rounded-full bg-black/5 p-0.5">
    {options.map((o) => (
      <button
        key={o.id}
        type="button"
        role="tab"
        aria-selected={value === o.id}
        onClick={() => onChange(o.id)}
        className={`rounded-full font-semibold uppercase tracking-[-0.02em] transition cursor-pointer inline-flex items-center gap-1.5 ${
          size === 'md' ? 'h-8 px-3.5 text-[12px]' : 'h-7 px-2.5 text-[10.5px]'
        } ${value === o.id ? 'bg-white text-black shadow-[0_1px_3px_rgba(0,0,0,0.12)]' : 'text-black/50 hover:text-black'}`}
      >
        {o.label}
      </button>
    ))}
  </div>
);

export const Count: React.FC<{ n: number }> = ({ n }) => <span className="tabular-nums text-black/40 font-medium">{n}</span>;

export const LiquidToggle: React.FC<{ on: boolean; disabled?: boolean; onChange: (on: boolean) => void; label: string }> = ({
  on,
  disabled,
  onChange,
  label: text,
}) => {
  const [pressed, setPressed] = useState(false);
  const [moving, setMoving] = useState<'left' | 'right' | null>(null);
  const [flips, setFlips] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  // Release on the window too: the pointer can leave the small switch before the button sees pointerup.
  useEffect(() => {
    if (!pressed) return;
    const up = () => setPressed(false);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [pressed]);

  const flip = () => {
    if (disabled) return;
    setMoving(on ? 'left' : 'right');
    setFlips((n) => n + 1);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMoving(null), 600);
    onChange(!on);
  };
  const release = () => setPressed(false);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={text}
      disabled={disabled}
      onClick={flip}
      onPointerDown={() => !disabled && setPressed(true)}
      onPointerUp={release}
      onPointerLeave={release}
      onPointerCancel={release}
      data-on={on}
      data-glass={pressed || moving !== null}
      data-moving={moving ?? undefined}
      className="liquid-toggle"
    >
      <span className="liquid-toggle__knob">
        {/* Keyed so the stretch animation restarts on every flip. */}
        <span key={flips} className="liquid-toggle__bubble" />
      </span>
    </button>
  );
};

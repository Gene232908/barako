// Class names and tones shared by the admin tabs (Outreach, Jobs).

export const textarea =
  'w-full rounded-xl border border-black/12 bg-white px-3.5 py-3 text-[14px] leading-relaxed outline-none transition focus:border-black placeholder:text-black/30 resize-none';
export const label = 'block text-[11px] font-semibold uppercase tracking-[-0.01em] text-black/50 mb-1.5';
export const btn =
  'h-9 px-4 rounded-full text-[12px] font-semibold uppercase tracking-[-0.02em] transition cursor-pointer disabled:opacity-40 disabled:cursor-default inline-flex items-center justify-center gap-1.5 whitespace-nowrap';
export const btnDark = `${btn} bg-black text-white hover:bg-black/85`;
export const btnLight = `${btn} border border-black/10 bg-white hover:border-black/30`;
export const iconBtn = 'w-8 h-8 shrink-0 rounded-full grid place-items-center transition cursor-pointer';
export const panel = 'min-w-0 rounded-2xl border border-black/7 bg-white flex flex-col';

export type Tone = 'neutral' | 'green' | 'blue' | 'red' | 'amber';
export const TONES: Record<Tone, string> = {
  neutral: 'bg-black/5 text-black/55',
  green: 'bg-[#e7f6ec] text-[#16733e]',
  blue: 'bg-[#e8f0fd] text-[#1d4fb8]',
  red: 'bg-[#fdecea] text-[#8a2a22]',
  amber: 'bg-[#fdf3e1] text-[#8a5a12]',
};

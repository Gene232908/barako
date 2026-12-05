import React from 'react';

export const Card: React.FC<{ title: string; aside?: React.ReactNode; children: React.ReactNode }> = ({ title, aside, children }) => (
  <section className="min-w-0 rounded-2xl border border-black/7 bg-white">
    <header className="flex items-center justify-between gap-3 px-4 sm:px-5 pt-4 sm:pt-5">
      <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">{title}</h3>
      {aside}
    </header>
    <div className="p-4 sm:p-5 pt-3 sm:pt-4">{children}</div>
  </section>
);

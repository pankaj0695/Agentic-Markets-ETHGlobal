// Line icons drawn in SVG (no emoji, so every renderer draws them the same).
const S = (p: { size?: number; children: React.ReactNode }) => (
  <svg width={p.size ?? 30} height={p.size ?? 30} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    {p.children}
  </svg>
);

export const IconCard = ({ size }: { size?: number }) => <S size={size}><rect x="2.5" y="5" width="19" height="14" rx="2.5" /><path d="M2.5 9.5h19M6.5 15h4" /></S>;
export const IconBolt = ({ size }: { size?: number }) => <S size={size}><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></S>;
export const IconClock = ({ size }: { size?: number }) => <S size={size}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></S>;
export const IconLock = ({ size }: { size?: number }) => <S size={size}><rect x="4.5" y="10.5" width="15" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></S>;
export const IconShield = ({ size }: { size?: number }) => <S size={size}><path d="M12 2.5 4.5 5.5v6c0 4.7 3.2 8.4 7.5 10 4.3-1.6 7.5-5.3 7.5-10v-6z" /><path d="m8.8 12 2.3 2.3 4.2-4.6" /></S>;
export const IconCoins = ({ size }: { size?: number }) => <S size={size}><ellipse cx="9" cy="7" rx="6" ry="3" /><path d="M3 7v4c0 1.7 2.7 3 6 3s6-1.3 6-3V7" /><path d="M9 14v3c0 1.7 2.7 3 6 3s6-1.3 6-3v-4c0-1.7-2.7-3-6-3" /></S>;
export const IconRobot = ({ size }: { size?: number }) => <S size={size}><rect x="4" y="8" width="16" height="11" rx="3" /><path d="M12 4v4M9 13h.01M15 13h.01M9.5 16.5h5" /></S>;
export const IconCheck = ({ size }: { size?: number }) => <S size={size}><circle cx="12" cy="12" r="9" /><path d="m8 12.3 2.7 2.7L16.2 9.5" /></S>;
export const IconX = ({ size }: { size?: number }) => <S size={size}><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></S>;
export const IconLedger = ({ size }: { size?: number }) => <S size={size}><path d="M5 3.5h11l3 3V20.5H5z" /><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4.5" /></S>;
export const IconGraph = ({ size }: { size?: number }) => <S size={size}><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="8" r="2.5" /><circle cx="10" cy="18" r="2.5" /><path d="m8.3 7 7.3.8M7 8.3l2.2 7.3M16.4 10l-4.6 6.3" /></S>;
export const IconGavel = ({ size }: { size?: number }) => <S size={size}><path d="m13 5 6 6M10.5 7.5l6 6M8 10l5.5-5.5 6 6L14 16zM3 21l7.5-7.5" /></S>;

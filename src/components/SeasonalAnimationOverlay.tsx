import React, { useMemo } from 'react';
import {
  BUILT_IN_SEASONAL_ANIMATIONS,
  type SeasonalAnimationConfig,
  type SeasonalAnimationPresetItem,
} from '../utils/portfolioSupabase';

interface SeasonalAnimationOverlayProps {
  config: SeasonalAnimationConfig;
  visitorEnabled: boolean;
  previewOverride?: SeasonalAnimationPresetItem | null;
  contained?: boolean;
}

const CONFETTI_COLORS = ['#f59e0b', '#38bdf8', '#10b981', '#f43f5e', '#a855f7', '#eab308'];
const LIGHT_COLORS = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#fbbf24', '#ec4899'];

function isSafeDisplayAssetUrl(url?: string): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('/')) {
    return true;
  }
  if (
    trimmed.startsWith('data:image/png;base64,') ||
    trimmed.startsWith('data:image/jpeg;base64,') ||
    trimmed.startsWith('data:image/webp;base64,') ||
    trimmed.startsWith('data:image/gif;base64,') ||
    trimmed.startsWith('data:image/svg+xml;base64,')
  ) {
    return true;
  }
  return false;
}

export const SeasonalAnimationOverlay: React.FC<SeasonalAnimationOverlayProps> = ({
  config,
  visitorEnabled,
  previewOverride,
  contained = false,
}) => {
  const activePreset = useMemo<SeasonalAnimationPresetItem | null>(() => {
    if (previewOverride) return previewOverride;
    if (!config.enabled || !visitorEnabled) return null;
    const allPresets = [...BUILT_IN_SEASONAL_ANIMATIONS, ...(config.customAnimations || [])];
    return allPresets.find((p) => p.id === config.activeAnimationId) || BUILT_IN_SEASONAL_ANIMATIONS[0];
  }, [config, visitorEnabled, previewOverride]);

  const countMultiplier =
    config.intensity === 'subtle' ? 0.6 : config.intensity === 'festive' ? 1.35 : 1;

  const particles = useMemo(() => {
    const baseCount = contained ? 18 : 30;
    const total = Math.max(8, Math.round(baseCount * countMultiplier));
    return Array.from({ length: total }, (_, idx) => {
      const seed = (idx * 37 + 13) % 100;
      const seed2 = (idx * 61 + 29) % 100;
      return {
        id: idx,
        left: `${(idx * (100 / total) + (seed % 5)) % 98}%`,
        top: `${(seed2 % 85) + 4}%`,
        delay: `${((seed % 45) / 10).toFixed(2)}s`,
        duration: `${(6.5 + (seed2 % 50) / 10).toFixed(2)}s`,
        size: 4 + (seed % 6),
        sway: `${((seed % 2 === 0 ? 1 : -1) * (16 + (seed2 % 28)))}px`,
        color: CONFETTI_COLORS[idx % CONFETTI_COLORS.length],
      };
    });
  }, [contained, countMultiplier]);

  const fireworks = useMemo(() => {
    const clusters = contained
      ? [
          { left: '24%', top: '34%', delay: '0s', color: '#fbbf24' },
          { left: '72%', top: '40%', delay: '1.2s', color: '#38bdf8' },
        ]
      : [
          { left: '18%', top: '26%', delay: '0s', color: '#fbbf24' },
          { left: '78%', top: '22%', delay: '1.3s', color: '#38bdf8' },
          { left: '50%', top: '32%', delay: '2.5s', color: '#f43f5e' },
          { left: '34%', top: '48%', delay: '3.6s', color: '#a855f7' },
        ];
    const sparksPerCluster = 12;
    return clusters.map((cluster, cIdx) => ({
      ...cluster,
      id: cIdx,
      sparks: Array.from({ length: sparksPerCluster }, (_, sIdx) => {
        const angle = (Math.PI * 2 * sIdx) / sparksPerCluster;
        const radius = contained ? 34 : 62;
        return {
          id: sIdx,
          bx: `${Math.round(Math.cos(angle) * radius)}px`,
          by: `${Math.round(Math.sin(angle) * radius)}px`,
        };
      }),
    }));
  }, [contained]);

  if (!activePreset) return null;

  const wrapperClass = contained
    ? 'pointer-events-none absolute inset-0 overflow-hidden z-10'
    : 'pointer-events-none fixed inset-0 overflow-hidden z-30';

  return (
    <div className={wrapperClass} aria-hidden="true">
      {/* Custom Uploaded Asset (rendered strictly as <img> so SVG/GIF/WebP/PNG cannot execute scripts) */}
      {activePreset.effect === 'custom_asset' && isSafeDisplayAssetUrl(activePreset.assetUrl) && (
        <div className="w-full h-full flex items-center justify-center opacity-75">
          <img
            src={activePreset.assetUrl}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            className="max-w-full max-h-full object-contain select-none"
          />
        </div>
      )}

      {/* Christmas: Soft Winter Snowfall */}
      {(activePreset.effect === 'snowfall' || activePreset.effect === 'santa_sleigh') &&
        particles.map((p) => (
          <span
            key={p.id}
            className="seasonal-anim-particle absolute -top-4 rounded-full bg-white/90 shadow-xs"
            style={
              {
                left: p.left,
                width: `${p.size}px`,
                height: `${p.size}px`,
                '--sway': p.sway,
                animation: `seasonalFall ${p.duration} linear ${p.delay} infinite`,
              } as React.CSSProperties
            }
          />
        ))}

      {/* Christmas: Santa Claus in a Sleigh Pulled by Reindeer gliding across the sky */}
      {activePreset.effect === 'santa_sleigh' && (
        <div
          className={`seasonal-anim-particle absolute left-0 ${contained ? 'top-6' : 'top-20 sm:top-24'} pointer-events-none select-none`}
          style={{
            animation: `santaSleighGlide ${contained ? '9s' : '18s'} linear 0.4s infinite`,
            willChange: 'transform, opacity',
          }}
        >
          <svg
            viewBox="0 0 360 88"
            className={contained ? 'w-56 h-14 drop-shadow-md' : 'w-72 sm:w-80 h-16 sm:h-20 drop-shadow-[0_6px_16px_rgba(15,23,42,0.45)]'}
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            {/* Glowing gold trail */}
            <path
              d="M6 62 C36 58, 66 64, 96 58"
              stroke="rgba(253,230,138,0.55)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray="6 6"
            />
            {/* Sleigh runner */}
            <path
              d="M62 66 C74 66, 118 66, 134 62 C142 60, 146 53, 142 47"
              stroke="#d97706"
              strokeWidth="3.5"
              strokeLinecap="round"
            />
            <path d="M78 58 L78 66 M118 57 L118 65" stroke="#d97706" strokeWidth="2.6" />
            {/* Sleigh body */}
            <path
              d="M66 42 L126 42 C131 42, 134 48, 131 55 C129 59, 122 60, 114 60 L74 60 C65 60, 62 52, 66 42 Z"
              fill="#b91c1c"
              stroke="#fde68a"
              strokeWidth="1.6"
            />
            {/* Gift sack */}
            <path
              d="M72 42 C68 28, 86 24, 92 38 L94 42 Z"
              fill="#92400e"
              stroke="#f59e0b"
              strokeWidth="1.2"
            />
            {/* Santa Claus */}
            <circle cx="107" cy="27" r="6" fill="#fde68a" />
            {/* Beard */}
            <path d="M104 29 C106 36, 114 35, 114 29 Z" fill="#ffffff" />
            {/* Hat */}
            <path d="M101 25 C103 16, 111 16, 113 24 Z" fill="#dc2626" />
            <circle cx="101" cy="20" r="2.1" fill="#ffffff" />
            {/* Coat */}
            <path d="M98 42 C99 33, 116 33, 117 42 Z" fill="#dc2626" />
            <rect x="97" y="40" width="21" height="2.4" fill="#1e293b" />
            {/* Reins */}
            <path
              d="M116 36 C158 46, 200 40, 294 34"
              stroke="#fde68a"
              strokeWidth="1.5"
              strokeOpacity="0.85"
            />
            {/* Reindeer 1 (Back) */}
            <g transform="translate(178, 22)" fill="#78350f">
              <ellipse cx="22" cy="24" rx="14" ry="7" />
              <path d="M32 21 L40 10 L46 12 L42 18 L34 25 Z" />
              <path d="M40 10 L38 2 M41 6 L35 4 M42 10 L46 2" stroke="#f5deb3" strokeWidth="1.4" strokeLinecap="round" />
              <path d="M13 28 L8 42 M18 29 L16 43 M28 28 L31 41 M32 27 L38 40" stroke="#78350f" strokeWidth="2.4" strokeLinecap="round" />
              <circle cx="8" cy="22" r="2" fill="#f5deb3" />
            </g>
            {/* Reindeer 2 (Middle) */}
            <g transform="translate(230, 18)" fill="#92400e">
              <ellipse cx="22" cy="24" rx="14" ry="7" />
              <path d="M32 21 L40 10 L46 12 L42 18 L34 25 Z" />
              <path d="M40 10 L38 2 M41 6 L35 4 M42 10 L46 2" stroke="#fde68a" strokeWidth="1.4" strokeLinecap="round" />
              <path d="M13 28 L8 42 M18 29 L16 43 M28 28 L31 41 M32 27 L38 40" stroke="#92400e" strokeWidth="2.4" strokeLinecap="round" />
              <circle cx="8" cy="22" r="2" fill="#f5deb3" />
            </g>
            {/* Reindeer 3 (Rudolph Lead) */}
            <g transform="translate(284, 15)" fill="#78350f">
              <ellipse cx="22" cy="24" rx="14" ry="7" />
              <path d="M32 21 L40 10 L47 12 L42 18 L34 25 Z" />
              <path d="M40 10 L38 2 M41 6 L35 4 M42 10 L46 2" stroke="#fde68a" strokeWidth="1.4" strokeLinecap="round" />
              <path d="M13 28 L8 42 M18 29 L16 43 M28 28 L31 41 M32 27 L38 40" stroke="#78350f" strokeWidth="2.4" strokeLinecap="round" />
              <circle cx="8" cy="22" r="2" fill="#f5deb3" />
              {/* Glowing red Rudolph nose */}
              <circle cx="47.5" cy="12" r="2.6" fill="#ef4444" />
              <circle cx="47.5" cy="12" r="5" fill="rgba(239,68,68,0.35)" />
            </g>
          </svg>
        </div>
      )}

      {/* Christmas: Twinkling Fairy Lights */}
      {activePreset.effect === 'fairy_lights' && (
        <div className={`w-full ${contained ? 'pt-2' : 'pt-16'} px-2 flex items-center justify-between gap-2`}>
          {Array.from({ length: contained ? 10 : 18 }, (_, i) => (
            <span
              key={i}
              className="seasonal-anim-particle w-2.5 h-2.5 rounded-full shrink-0"
              style={{
                backgroundColor: LIGHT_COLORS[i % LIGHT_COLORS.length],
                boxShadow: `0 0 10px ${LIGHT_COLORS[i % LIGHT_COLORS.length]}`,
                animation: `seasonalTwinkle ${(1.8 + (i % 4) * 0.45).toFixed(2)}s ease-in-out ${(i * 0.18).toFixed(2)}s infinite`,
              }}
            />
          ))}
        </div>
      )}

      {/* Christmas: Golden Winter Stars */}
      {activePreset.effect === 'golden_stars' &&
        particles.slice(0, contained ? 14 : 24).map((p) => (
          <span
            key={p.id}
            className="seasonal-anim-particle absolute select-none leading-none font-bold"
            style={{
              left: p.left,
              top: p.top,
              fontSize: `${p.size + 8}px`,
              color: p.id % 3 === 0 ? '#dc2626' : '#f59e0b',
              animation: `seasonalFloatDrift ${(3.5 + (p.id % 4) * 0.7).toFixed(2)}s ease-in-out ${p.delay} infinite`,
            }}
          >
            ✦
          </span>
        ))}

      {/* New Year (Mature): Golden Horizon Fireworks — fine silk-gold ray starbursts */}
      {activePreset.effect === 'golden_fireworks' &&
        (contained
          ? [
              { left: '26%', top: '38%', delay: '0s', color: '#f5d07a' },
              { left: '72%', top: '42%', delay: '1.5s', color: '#e2e8f0' },
            ]
          : [
              { left: '16%', top: '24%', delay: '0s', color: '#f5d07a' },
              { left: '82%', top: '20%', delay: '1.4s', color: '#e2e8f0' },
              { left: '48%', top: '30%', delay: '2.9s', color: '#d4af37' },
              { left: '30%', top: '46%', delay: '4.1s', color: '#cbd5e1' },
            ]
        ).map((burst, bIdx) => (
          <div key={bIdx} className="absolute" style={{ left: burst.left, top: burst.top }}>
            {Array.from({ length: 16 }, (_, rIdx) => (
              <span
                key={rIdx}
                className="seasonal-anim-particle absolute origin-left rounded-full"
                style={
                  {
                    width: contained ? '18px' : '28px',
                    height: '1.5px',
                    background: `linear-gradient(90deg, transparent, ${burst.color})`,
                    '--deg': `${rIdx * 22.5}deg`,
                    '--len': contained ? '28px' : '54px',
                    animation: `goldenRayBurst 3.4s ease-out ${burst.delay} infinite`,
                  } as React.CSSProperties
                }
              />
            ))}
          </div>
        ))}

      {/* New Year (Mature): Midnight Champagne Glow — serene rising warm bokeh orbs */}
      {activePreset.effect === 'champagne_bokeh' &&
        particles.slice(0, contained ? 14 : 24).map((p) => (
          <span
            key={p.id}
            className="seasonal-anim-particle absolute bottom-0 rounded-full"
            style={
              {
                left: p.left,
                width: `${(p.size + 4) * (contained ? 0.9 : 1.45)}px`,
                height: `${(p.size + 4) * (contained ? 0.9 : 1.45)}px`,
                background:
                  p.id % 3 === 0
                    ? 'radial-gradient(circle, rgba(254,243,199,0.75) 0%, rgba(212,175,55,0.18) 65%, transparent 100%)'
                    : 'radial-gradient(circle, rgba(248,250,252,0.65) 0%, rgba(148,163,184,0.15) 65%, transparent 100%)',
                '--drift': p.sway,
                animation: `champagneRise ${(7.5 + (p.id % 5) * 1.1).toFixed(2)}s ease-in-out ${p.delay} infinite`,
              } as React.CSSProperties
            }
          />
        ))}

      {/* New Year (Mature): Gala Starlight Curtain — fine architectural descending shimmer streaks */}
      {activePreset.effect === 'gala_starlight' &&
        particles.slice(0, contained ? 12 : 22).map((p) => (
          <span
            key={p.id}
            className="seasonal-anim-particle absolute -top-24 rounded-full"
            style={{
              left: p.left,
              width: '1.5px',
              height: `${contained ? 42 : 78 + (p.id % 4) * 18}px`,
              background:
                p.id % 2 === 0
                  ? 'linear-gradient(180deg, transparent, rgba(245,208,122,0.85), transparent)'
                  : 'linear-gradient(180deg, transparent, rgba(226,232,240,0.8), transparent)',
              animation: `galaShimmer ${(5.2 + (p.id % 5) * 0.85).toFixed(2)}s linear ${p.delay} infinite`,
            }}
          />
        ))}

      {/* New Year: Champagne Fireworks */}
      {activePreset.effect === 'fireworks' &&
        fireworks.map((fw) => (
          <div
            key={fw.id}
            className="absolute"
            style={{ left: fw.left, top: fw.top }}
          >
            {fw.sparks.map((s) => (
              <span
                key={s.id}
                className="seasonal-anim-particle absolute w-1.5 h-1.5 rounded-full"
                style={
                  {
                    backgroundColor: fw.color,
                    boxShadow: `0 0 8px ${fw.color}`,
                    '--bx': s.bx,
                    '--by': s.by,
                    animation: `seasonalFireworkBurst 2.6s ease-out ${fw.delay} infinite`,
                  } as React.CSSProperties
                }
              />
            ))}
          </div>
        ))}

      {/* New Year: Celebration Confetti */}
      {activePreset.effect === 'confetti' &&
        particles.map((p) => (
          <span
            key={p.id}
            className="seasonal-anim-particle absolute -top-4 rounded-xs"
            style={
              {
                left: p.left,
                width: `${p.size + 2}px`,
                height: `${Math.max(4, p.size - 1)}px`,
                backgroundColor: p.color,
                '--sway': p.sway,
                animation: `seasonalFall ${p.duration} linear ${p.delay} infinite`,
              } as React.CSSProperties
            }
          />
        ))}

      {/* New Year: Midnight Sparkles */}
      {activePreset.effect === 'midnight_sparkles' &&
        particles.slice(0, contained ? 14 : 26).map((p) => (
          <span
            key={p.id}
            className="seasonal-anim-particle absolute rounded-full"
            style={{
              left: p.left,
              top: p.top,
              width: `${Math.max(4, p.size - 1)}px`,
              height: `${Math.max(4, p.size - 1)}px`,
              backgroundColor: p.id % 2 === 0 ? '#fde68a' : '#38bdf8',
              boxShadow: `0 0 10px ${p.id % 2 === 0 ? '#fbbf24' : '#38bdf8'}`,
              animation: `seasonalTwinkle ${(2.2 + (p.id % 5) * 0.4).toFixed(2)}s ease-in-out ${p.delay} infinite`,
            }}
          />
        ))}
    </div>
  );
};


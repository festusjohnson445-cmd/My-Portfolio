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
      {activePreset.effect === 'snowfall' &&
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

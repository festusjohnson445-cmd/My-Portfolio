import React, { useState } from 'react';
import {
  Sparkles,
  Snowflake,
  Upload,
  Download,
  Trash2,
  CheckCircle2,
  Play,
  Pause,
  Loader2,
  Eye,
} from 'lucide-react';
import {
  BUILT_IN_SEASONAL_ANIMATIONS,
  uploadFileToBucket,
  type SeasonalAnimationConfig,
  type SeasonalAnimationPresetItem,
} from '../utils/portfolioSupabase';
import { SeasonalAnimationOverlay } from './SeasonalAnimationOverlay';

interface SeasonalAnimationsAdminSectionProps {
  config: SeasonalAnimationConfig;
  onChange: (next: SeasonalAnimationConfig) => void;
  onNotice: (msg: string) => void;
}

const ALLOWED_EXTENSIONS = new Set(['json', 'gif', 'webp', 'png', 'svg']);
const MAX_ASSET_BYTES = 5 * 1024 * 1024; // 5MB safe cap

function isSafeSvgText(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (
    lower.includes('<script') ||
    lower.includes('javascript:') ||
    lower.includes('<foreignobject') ||
    lower.includes('<iframe') ||
    lower.includes('<object') ||
    lower.includes('<embed') ||
    /\bon[a-z]+\s*=/i.test(raw)
  ) {
    return false;
  }
  return lower.includes('<svg');
}

export const SeasonalAnimationsAdminSection: React.FC<SeasonalAnimationsAdminSectionProps> = ({
  config,
  onChange,
  onNotice,
}) => {
  const [uploading, setUploading] = useState(false);
  const [previewItem, setPreviewItem] = useState<SeasonalAnimationPresetItem | null>(null);
  const [customTitle, setCustomTitle] = useState('');
  const [customSeason, setCustomSeason] = useState<'christmas' | 'new_year' | 'custom'>('christmas');

  const allAnimations = [...BUILT_IN_SEASONAL_ANIMATIONS, ...(config.customAnimations || [])];
  const activeAnimation =
    allAnimations.find((a) => a.id === config.activeAnimationId) || BUILT_IN_SEASONAL_ANIMATIONS[0];

  const handleDownloadAnimation = async (item: SeasonalAnimationPresetItem) => {
    try {
      if (item.assetUrl && item.effect === 'custom_asset') {
        const res = await fetch(item.assetUrl);
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          const ext = item.assetType || 'bin';
          a.href = url;
          a.download = `${item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.${ext}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          onNotice(`Downloaded "${item.name}".`);
          return;
        }
      }
      const manifest = {
        id: item.id,
        season: item.season,
        name: item.name,
        description: item.description,
        effect: item.effect,
        intensity: config.intensity || item.intensity || 'medium',
        color: item.color || '#ffffff',
        exportedAt: new Date().toISOString(),
      };
      const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${item.id}.fesline-animation.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onNotice(`Exported "${item.name}" animation package.`);
    } catch {
      onNotice('Unable to download animation package right now.');
    }
  };

  const handleUploadAnimation = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      onNotice('Unsupported file type. Upload .json, .gif, .webp, .png, or .svg only.');
      return;
    }
    if (file.size > MAX_ASSET_BYTES) {
      onNotice('Animation file exceeds the 5 MB limit.');
      return;
    }

    setUploading(true);
    try {
      const displayName =
        customTitle.trim() ||
        file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() ||
        'Custom Seasonal Animation';

      if (ext === 'json') {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') {
          onNotice('Invalid animation JSON file.');
          return;
        }
        const validEffects = new Set([
          'snowfall',
          'santa_sleigh',
          'fairy_lights',
          'golden_stars',
          'fireworks',
          'golden_fireworks',
          'champagne_bokeh',
          'gala_starlight',
          'confetti',
          'midnight_sparkles',
        ]);
        const effect = validEffects.has(String(parsed.effect))
          ? (String(parsed.effect) as SeasonalAnimationPresetItem['effect'])
          : customSeason === 'new_year'
          ? 'fireworks'
          : 'snowfall';

        const newItem: SeasonalAnimationPresetItem = {
          id: `custom_${Date.now()}`,
          season: customSeason,
          name: String(parsed.name || displayName).slice(0, 60),
          description: String(parsed.description || 'Imported custom seasonal preset').slice(0, 140),
          effect,
          assetType: 'json',
          intensity:
            parsed.intensity === 'subtle' || parsed.intensity === 'festive' || parsed.intensity === 'medium'
              ? parsed.intensity
              : 'medium',
          color: /^#[0-9a-fA-F]{3,8}$/.test(String(parsed.color || '')) ? String(parsed.color) : '#ffffff',
          isCustom: true,
        };
        onChange({
          ...config,
          customAnimations: [...(config.customAnimations || []), newItem],
        });
        setPreviewItem(newItem);
        setCustomTitle('');
        onNotice(`Uploaded "${newItem.name}". Preview or download it, then click Activate.`);
        return;
      }

      if (ext === 'svg') {
        const rawSvg = await file.text();
        if (!isSafeSvgText(rawSvg)) {
          onNotice('SVG rejected: active scripts or unsafe elements are not allowed.');
          return;
        }
      }

      let resolvedAssetUrl = '';
      try {
        const uploaded = await uploadFileToBucket('articles', file, 'seasonal-animations');
        resolvedAssetUrl = uploaded.publicUrl;
      } catch {
        // Safe local fallback only for small assets (< 400KB) if bucket upload fails offline
        if (file.size <= 400 * 1024) {
          resolvedAssetUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('Failed to read asset'));
            reader.readAsDataURL(file);
          });
        } else {
          throw new Error('Could not upload animation asset to Supabase Storage.');
        }
      }

      const newItem: SeasonalAnimationPresetItem = {
        id: `custom_${Date.now()}`,
        season: customSeason,
        name: displayName.slice(0, 60),
        description: `Uploaded ${ext.toUpperCase()} seasonal animation`,
        effect: 'custom_asset',
        assetUrl: resolvedAssetUrl,
        assetType: ext as SeasonalAnimationPresetItem['assetType'],
        intensity: config.intensity || 'medium',
        isCustom: true,
      };
      onChange({
        ...config,
        customAnimations: [...(config.customAnimations || []), newItem],
      });
      setPreviewItem(newItem);
      setCustomTitle('');
      onNotice(`Uploaded "${newItem.name}". Preview or download it, then click Activate.`);
    } catch (err: any) {
      onNotice(err?.message || 'Failed to upload animation asset.');
    } finally {
      setUploading(false);
    }
  };

  const handleActivate = (item: SeasonalAnimationPresetItem) => {
    onChange({
      ...config,
      enabled: true,
      activeAnimationId: item.id,
    });
    setPreviewItem(item);
    onNotice(`"${item.name}" is now selected & enabled. Click "Save Website Settings" to publish globally.`);
  };

  const handleDeleteCustom = (id: string) => {
    const nextCustom = (config.customAnimations || []).filter((c) => c.id !== id);
    const nextActiveId =
      config.activeAnimationId === id ? BUILT_IN_SEASONAL_ANIMATIONS[0].id : config.activeAnimationId;
    onChange({
      ...config,
      activeAnimationId: nextActiveId,
      customAnimations: nextCustom,
    });
    if (previewItem?.id === id) setPreviewItem(null);
    onNotice('Custom animation removed.');
  };

  const christmasPresets = allAnimations.filter((a) => a.season === 'christmas');
  const newYearPresets = allAnimations.filter((a) => a.season === 'new_year');
  const otherCustom = allAnimations.filter((a) => a.season === 'custom');

  return (
    <div className="w-full max-w-full overflow-hidden p-3.5 sm:p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-4 text-xs">
      {/* Header & Global Enable Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h4 className="font-bold text-slate-950 text-sm flex items-center gap-1.5">
            <Snowflake className="w-4 h-4 text-cyan-800" />
            <span>Christmas &amp; New Year Seasonal Animations</span>
          </h4>
          <p className="text-[11px] text-slate-600 mt-0.5">
            Select, download, preview, or upload seasonal animations and toggle them on or off for all visitors.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <select
            value={config.intensity}
            onChange={(e) =>
              onChange({
                ...config,
                intensity: e.target.value as SeasonalAnimationConfig['intensity'],
              })
            }
            aria-label="Animation intensity"
            className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-800 text-[11px] font-semibold"
          >
            <option value="subtle">Intensity: Subtle</option>
            <option value="medium">Intensity: Medium</option>
            <option value="festive">Intensity: Festive</option>
          </select>

          <button
            type="button"
            onClick={() => onChange({ ...config, enabled: !config.enabled })}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap transition-colors ${
              config.enabled
                ? 'bg-emerald-700 hover:bg-emerald-800 text-white'
                : 'bg-slate-800 hover:bg-slate-900 text-white'
            }`}
          >
            {config.enabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span>{config.enabled ? 'Animations Enabled (Active)' : 'Animations Disabled'}</span>
          </button>
        </div>
      </div>

      {/* Live Mini Preview Box */}
      <div className="relative h-36 sm:h-44 rounded-xl bg-slate-900 border border-slate-700 overflow-hidden flex items-center justify-center">
        <SeasonalAnimationOverlay
          config={{ ...config, enabled: true }}
          visitorEnabled={true}
          previewOverride={previewItem || activeAnimation}
          contained={true}
        />
        <div className="relative z-20 text-center px-4">
          <p className="text-[11px] uppercase tracking-wider text-cyan-300 font-semibold">
            Live Preview
          </p>
          <p className="text-white font-bold text-sm mt-0.5">
            {(previewItem || activeAnimation).name}
          </p>
          <p className="text-slate-300 text-[11px] mt-0.5">
            {config.enabled ? 'Will display on the live site once saved' : 'Currently paused for visitors'}
          </p>
        </div>
      </div>

      {/* Upload Custom Animation Section */}
      <div className="p-3 rounded-xl bg-white border border-slate-200 space-y-2.5">
        <div className="font-bold text-slate-900 flex items-center gap-1.5">
          <Upload className="w-3.5 h-3.5 text-cyan-800" />
          <span>Upload Custom Animation (.json, .gif, .webp, .png, .svg)</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input
            type="text"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            placeholder="Animation name (optional)"
            className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
          />
          <select
            value={customSeason}
            onChange={(e) => setCustomSeason(e.target.value as 'christmas' | 'new_year' | 'custom')}
            className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs bg-white"
          >
            <option value="christmas">Category: Christmas</option>
            <option value="new_year">Category: New Year</option>
            <option value="custom">Category: Custom Seasonal</option>
          </select>
          <label className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-900 hover:bg-cyan-800 text-white font-semibold cursor-pointer whitespace-nowrap">
            {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
            <span>{uploading ? 'Uploading...' : 'Select & Upload File'}</span>
            <input
              type="file"
              accept=".json,.gif,.webp,.png,.svg,application/json,image/gif,image/webp,image/png,image/svg+xml"
              onChange={handleUploadAnimation}
              disabled={uploading}
              className="hidden"
            />
          </label>
        </div>
        <p className="text-[10.5px] text-slate-500">
          Max 5 MB. Uploaded SVGs are rendered strictly as static images and scanned to block active scripts.
        </p>
      </div>

      {/* Preset Library Sections */}
      {[
        { title: 'Christmas Animations', items: christmasPresets, icon: <Snowflake className="w-3.5 h-3.5 text-cyan-800" /> },
        { title: 'New Year Animations', items: newYearPresets, icon: <Sparkles className="w-3.5 h-3.5 text-amber-600" /> },
        ...(otherCustom.length > 0
          ? [{ title: 'Uploaded Custom Animations', items: otherCustom, icon: <Upload className="w-3.5 h-3.5 text-slate-700" /> }]
          : []),
      ].map((group) => (
        <div key={group.title} className="space-y-2">
          <h5 className="font-bold text-slate-900 text-xs flex items-center gap-1.5">
            {group.icon}
            <span>{group.title}</span>
          </h5>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {group.items.map((item) => {
              const isSelected = config.activeAnimationId === item.id;
              return (
                <div
                  key={item.id}
                  className={`p-3 rounded-xl border bg-white flex flex-col justify-between gap-2.5 transition-all ${
                    isSelected ? 'border-cyan-800 ring-2 ring-cyan-800/20' : 'border-slate-200 hover:border-slate-400'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-bold text-slate-950 text-xs leading-snug">{item.name}</span>
                      {isSelected && config.enabled && (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      )}
                    </div>
                    <p className="text-[11px] text-slate-600 leading-relaxed">{item.description}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setPreviewItem(item)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 text-[10.5px] font-semibold cursor-pointer"
                    >
                      <Eye className="w-3 h-3" />
                      <span>Preview</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadAnimation(item)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800 text-[10.5px] font-semibold cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      <span>Download</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleActivate(item)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10.5px] font-bold cursor-pointer ml-auto ${
                        isSelected && config.enabled
                          ? 'bg-emerald-700 text-white'
                          : 'bg-cyan-900 hover:bg-cyan-800 text-white'
                      }`}
                    >
                      <span>{isSelected && config.enabled ? 'Active' : 'Activate'}</span>
                    </button>
                    {item.isCustom && (
                      <button
                        type="button"
                        onClick={() => handleDeleteCustom(item.id)}
                        className="p-1 rounded-md text-rose-600 hover:bg-rose-50 cursor-pointer"
                        title="Remove custom animation"
                        aria-label={`Remove ${item.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
};

import React, { useEffect, useState } from 'react';
import { Download, Eye, FileText, Image as ImageIcon, Loader2, Play, Lock } from 'lucide-react';
import { resolveR2AccessUrl } from '../utils/r2Upload';

export interface PrivateChatR2AttachmentData {
  id: string;
  name: string;
  size: string;
  type: 'image' | 'video' | 'pdf' | 'cad' | 'doc' | 'audio' | 'voice';
  bucket_key: string;
  mime_type?: string;
  r2AccessToken?: string | null;
}

interface PrivateChatR2AttachmentProps {
  attachment: PrivateChatR2AttachmentData;
  conversationId: string;
  visitorId?: string;
  email?: string;
  onExpandImage?: (url: string) => void;
}

export const PrivateChatR2Attachment: React.FC<PrivateChatR2AttachmentProps> = ({
  attachment,
  conversationId,
  visitorId,
  email,
  onExpandImage,
}) => {
  const isImage =
    attachment.type === 'image' ||
    (attachment.mime_type || '').startsWith('image/') ||
    /\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(attachment.name || '');
  const isVideo =
    attachment.type === 'video' ||
    (attachment.mime_type || '').startsWith('video/') ||
    /\.(mp4|mov|webm|m4v|mkv|avi|3gp|ogv)$/i.test(attachment.name || '');
  const isPdf =
    attachment.type === 'pdf' ||
    attachment.mime_type === 'application/pdf' ||
    /\.pdf$/i.test(attachment.name || '');
  const isCad =
    attachment.type === 'cad' ||
    /\.(step|stp|sldprt|sldasm|iges|igs|dwg|dxf|stl)$/i.test(attachment.name || '');

  const [signedPreviewUrl, setSignedPreviewUrl] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!isImage && !isVideo) return;
    let active = true;
    setLoadingPreview(true);
    setErrorText(null);
    resolveR2AccessUrl({
      bucketKey: attachment.bucket_key,
      fileName: attachment.name,
      mimeType: attachment.mime_type,
      download: false,
      conversationId,
      visitorId,
      email,
      accessToken: attachment.r2AccessToken,
    })
      .then((url) => {
        if (active) setSignedPreviewUrl(url);
      })
      .catch((err: any) => {
        if (active) setErrorText(err?.message || 'Unable to load private media.');
      })
      .finally(() => {
        if (active) setLoadingPreview(false);
      });
    return () => {
      active = false;
    };
  }, [attachment.bucket_key, attachment.name, attachment.mime_type, attachment.r2AccessToken, conversationId, visitorId, email, isImage, isVideo]);

  const handleAuthorizedDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setErrorText(null);
    try {
      const signedDownloadUrl = await resolveR2AccessUrl({
        bucketKey: attachment.bucket_key,
        fileName: attachment.name,
        mimeType: attachment.mime_type,
        download: true,
        conversationId,
        visitorId,
        email,
        accessToken: attachment.r2AccessToken,
      });
      const a = document.createElement('a');
      a.href = signedDownloadUrl;
      a.download = attachment.name;
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err: any) {
      setErrorText(err?.message || 'Download authorization failed.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="p-2 rounded-xl bg-black/5 flex flex-col gap-2 text-xs border border-black/10 overflow-hidden">
      {isImage && (
        <div className="w-full max-h-56 overflow-hidden rounded-lg bg-slate-900/10 flex items-center justify-center relative group/img min-h-[80px]">
          {loadingPreview ? (
            <Loader2 className="w-5 h-5 text-slate-600 animate-spin" />
          ) : signedPreviewUrl ? (
            <>
              <img
                src={signedPreviewUrl}
                alt={attachment.name}
                className="max-h-56 w-full object-contain cursor-pointer hover:scale-102 transition-transform"
                onClick={() => onExpandImage?.(signedPreviewUrl)}
              />
              {onExpandImage && (
                <button
                  type="button"
                  onClick={() => onExpandImage(signedPreviewUrl)}
                  className="absolute bottom-2 right-2 p-1.5 rounded-lg bg-black/70 text-white opacity-0 group-hover/img:opacity-100 transition-opacity text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Eye className="w-3 h-3" />
                  <span>Expand</span>
                </button>
              )}
            </>
          ) : (
            <span className="text-[10px] text-slate-500 px-2 py-3 text-center">
              {errorText || 'Private image'}
            </span>
          )}
        </div>
      )}

      {isVideo && (
        <div className="w-full max-h-64 overflow-hidden rounded-lg bg-slate-950 flex items-center justify-center min-h-[120px]">
          {loadingPreview ? (
            <Loader2 className="w-5 h-5 text-white animate-spin" />
          ) : signedPreviewUrl ? (
            <video
              src={signedPreviewUrl}
              controls
              playsInline
              preload="metadata"
              className="w-full max-h-64 object-contain"
            />
          ) : (
            <span className="text-[10px] text-slate-300 px-2 py-4 text-center">
              {errorText || 'Private video'}
            </span>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          {isVideo ? (
            <Play className="w-4 h-4 text-cyan-700 shrink-0" />
          ) : isPdf ? (
            <FileText className="w-4 h-4 text-red-600 shrink-0" />
          ) : isCad ? (
            <FileText className="w-4 h-4 text-cyan-700 shrink-0" />
          ) : (
            <ImageIcon className="w-4 h-4 text-emerald-600 shrink-0" />
          )}
          <div className="min-w-0">
            <p className="font-semibold truncate text-[11px] text-slate-900" title={attachment.name}>
              {attachment.name}
            </p>
            <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
              <span>{attachment.size}</span>
              <span className="inline-flex items-center gap-0.5 text-slate-600" title="Private encrypted download">
                <Lock className="w-2.5 h-2.5" />
                <span>Private</span>
              </span>
            </div>
          </div>
        </div>

        <button
          type="button"
          disabled={downloading}
          onClick={() => void handleAuthorizedDownload()}
          className="w-7 h-7 bg-[#243346] hover:bg-[#1a2533] disabled:opacity-60 text-white rounded-lg shadow-2xs shrink-0 inline-flex items-center justify-center cursor-pointer transition-colors"
          title={`Download ${attachment.name}`}
          aria-label={`Download ${attachment.name}`}
        >
          {downloading ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Download className="w-3.5 h-3.5" />
          )}
        </button>
      </div>

      {errorText && !isImage && !isVideo && (
        <p className="text-[10px] text-rose-700 leading-tight">{errorText}</p>
      )}
    </div>
  );
};

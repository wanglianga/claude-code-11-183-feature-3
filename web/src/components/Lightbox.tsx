import { useEffect, useState } from 'react';
import { safeMediaUrl, formatBytes, type PhotoDto } from '../api';

interface Props {
  photo: PhotoDto | null;
  onClose: () => void;
}

export default function Lightbox({ photo, onClose }: Props) {
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [photo?.id]);

  useEffect(() => {
    if (!photo) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [photo, onClose]);

  if (!photo) return null;
  const src = safeMediaUrl(photo.fullUrl);

  return (
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={photo.title ?? '照片预览'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lightbox-panel">
        <div className="lightbox-img-wrap">
          {imgError || !src ? (
            <div className="lb-error">
              {photo.status === 'revoked'
                ? '该引用已被主人撤回，媒体不再提供。'
                : '这张照片暂时无法加载（可能已被撤回或无权访问）。'}
            </div>
          ) : (
            <img
              src={src}
              alt={photo.title ?? '纪念照片'}
              onError={() => setImgError(true)}
              referrerPolicy="no-referrer"
            />
          )}
        </div>
        <div className="lightbox-caption">
          <div className="lb-text">
            <h3>
              {photo.title ?? `照片 ${photo.seq}`}
              {photo.common && <span className="tag tag-common" style={{ marginLeft: 8 }}>常用</span>}
            </h3>
            <p>{photo.caption}</p>
            {photo.fullBytes ? (
              <p className="mono" style={{ marginTop: 6, fontSize: 11.5 }}>
                原图视图 {formatBytes(photo.fullBytes)} · 编号 #{String(photo.seq).padStart(2, '0')}
              </p>
            ) : null}
          </div>
          <button className="lightbox-close" onClick={onClose} aria-label="关闭预览">
            ✕
          </button>
        </div>
      </div>
    </div>
  );
}

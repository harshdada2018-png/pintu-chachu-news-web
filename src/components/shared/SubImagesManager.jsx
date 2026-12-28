import React from 'react';
import { X } from 'lucide-react';

/**
 * Shared Sub-Images & Paragraph Placement Manager for Admin, Editor, and Reporter Desks.
 * Preserves existing broadsheet CSS theme tokens across light and dark modes.
 */
export default function SubImagesManager({
  featuredImage = '',
  galleryImages = [],
  onSetFeaturedImage,
  onChangeGalleryImages,
  maxImages = 10
}) {
  const list = Array.isArray(galleryImages) ? galleryImages : [];
  if (list.length === 0) return null;

  const headUrl = featuredImage || list[0]?.url || '';
  const normalizedItems = list.reduce((acc, rawItem) => {
    const item = typeof rawItem === 'string' ? { url: rawItem, caption: '', afterParagraph: '' } : rawItem;
    if (!item || !item.url) return acc;
    const isHead = headUrl === item.url;
    const prevSubCount = acc.filter(x => !x.isHead).length;
    acc.push({
      item,
      isHead,
      subNumber: isHead ? 0 : prevSubCount + 1
    });
    return acc;
  }, []);

  return (
    <div style={{ marginTop: '0.75rem' }}>
      <div style={{ fontSize: '0.725rem', fontWeight: '800', color: 'var(--text-subtle)', marginBottom: '0.45rem' }}>
        Article Images ({list.length}/{maxImages} — Click image to set as Top Head Image; others appear between paragraphs)
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))', gap: '0.55rem' }}>
        {normalizedItems.map(({ item, isHead, subNumber }, idx) => {
          const autoPara = subNumber;
          const afterParaValue = item.afterParagraph ? String(item.afterParagraph) : '';

          return (
            <div
              key={`${item.url}-${idx}`}
              style={{
                background: 'var(--bg-surface)',
                border: isHead ? '2px solid var(--accent-crimson)' : '1px solid var(--border-medium)',
                borderRadius: 'var(--radius-sm)',
                padding: '0.4rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.35rem'
              }}
            >
              <div style={{ position: 'relative', width: '100%', height: '84px', borderRadius: '3px', overflow: 'hidden', background: 'var(--bg-secondary)' }}>
                <img
                  src={item.url}
                  alt={`Story media ${idx + 1}`}
                  onClick={() => onSetFeaturedImage && onSetFeaturedImage(item.url)}
                  style={{ width: '100%', height: '100%', objectFit: 'cover', cursor: 'pointer', display: 'block' }}
                  title="Click to set as Top Head Image"
                />
                <span style={{
                  position: 'absolute',
                  bottom: '4px',
                  left: '4px',
                  background: isHead ? 'var(--accent-crimson)' : 'rgba(0,0,0,0.75)',
                  color: '#FFFFFF',
                  fontSize: '0.65rem',
                  fontWeight: '800',
                  padding: '2px 6px',
                  borderRadius: '3px',
                  pointerEvents: 'none'
                }}>
                  {isHead ? 'HEAD IMAGE' : `SUB #${subNumber}`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const next = list.filter((_, i) => i !== idx);
                    if (onChangeGalleryImages) onChangeGalleryImages(next, isHead);
                  }}
                  style={{
                    position: 'absolute',
                    top: '4px',
                    right: '4px',
                    background: 'rgba(0,0,0,0.78)',
                    color: '#FFFFFF',
                    border: 'none',
                    borderRadius: '3px',
                    padding: '3px 5px',
                    cursor: 'pointer',
                    lineHeight: 1
                  }}
                  title="Remove image"
                >
                  <X size={11} />
                </button>
              </div>

              {!isHead && (
                <>
                  <select
                    value={afterParaValue}
                    onChange={(e) => {
                      const val = e.target.value ? Number(e.target.value) : '';
                      const next = list.map((g, i) => {
                        if (i !== idx) return g;
                        const base = typeof g === 'string' ? { url: g, caption: '' } : g;
                        return { ...base, afterParagraph: val };
                      });
                      if (onChangeGalleryImages) onChangeGalleryImages(next, false);
                    }}
                    style={{
                      width: '100%',
                      padding: '0.32rem 0.45rem',
                      fontSize: '0.74rem',
                      borderRadius: '3px',
                      border: '1px solid var(--border-medium)',
                      background: 'var(--bg-main)',
                      color: 'var(--text-main)'
                    }}
                  >
                    <option value="">Auto (After Para {autoPara})</option>
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((pNum) => (
                      <option key={pNum} value={String(pNum)}>
                        After Paragraph {pNum}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={item.caption || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      const next = list.map((g, i) => {
                        if (i !== idx) return g;
                        const base = typeof g === 'string' ? { url: g, caption: '' } : g;
                        return { ...base, caption: val };
                      });
                      if (onChangeGalleryImages) onChangeGalleryImages(next, false);
                    }}
                    placeholder="Sub-image caption (optional)"
                    style={{
                      width: '100%',
                      padding: '0.3rem 0.45rem',
                      fontSize: '0.72rem',
                      borderRadius: '3px',
                      border: '1px solid var(--border-medium)',
                      background: 'var(--bg-main)',
                      color: 'var(--text-main)',
                      boxSizing: 'border-box'
                    }}
                  />
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

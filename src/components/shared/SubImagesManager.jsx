import React, { useState } from 'react';
import { X, Crop, Check } from 'lucide-react';
import { getArticleImageStyles } from '../../utils/markdownRenderer';

const SIZE_OPTIONS = [
  { id: 'full', label: 'Full (100%)' },
  { id: 'large', label: 'Large (80%)' },
  { id: 'medium', label: 'Medium (60%)' },
  { id: 'small', label: 'Small (42%)' },
];

const FIT_OPTIONS = [
  { id: 'natural', label: 'Full Photo (No Crop)' },
  { id: '16:9', label: '16:9 Wide' },
  { id: '4:3', label: '4:3 Standard' },
  { id: '1:1', label: '1:1 Square' },
  { id: '4:5', label: '4:5 Portrait' },
];

const FOCUS_PRESETS = [
  { label: 'Top / Face', x: 50, y: 15 },
  { label: 'Center', x: 50, y: 50 },
  { label: 'Bottom', x: 50, y: 85 },
];

/**
 * Shared Sub-Images, Resize, Crop/Frame & Paragraph Placement Manager for Admin, Editor, and Reporter Desks.
 * Preserves existing broadsheet CSS theme tokens across light and dark modes.
 */
export default function SubImagesManager({
  featuredImage = '',
  galleryImages = [],
  onSetFeaturedImage,
  onChangeGalleryImages,
  maxImages = 10
}) {
  const [editingIdx, setEditingIdx] = useState(null);
  const [draftFrame, setDraftFrame] = useState({ size: 'full', fit: 'natural', focalX: 50, focalY: 50 });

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

  const openAdjustModal = (idx, item) => {
    setEditingIdx(idx);
    setDraftFrame({
      size: item.size || 'full',
      fit: item.fit || 'natural',
      focalX: item.focalX ?? 50,
      focalY: item.focalY ?? 50
    });
  };

  const applyAdjustModal = () => {
    if (editingIdx === null) return;
    const next = list.map((g, i) => {
      if (i !== editingIdx) return g;
      const base = typeof g === 'string' ? { url: g, caption: '' } : g;
      return {
        ...base,
        size: draftFrame.size,
        fit: draftFrame.fit,
        focalX: draftFrame.focalX,
        focalY: draftFrame.focalY
      };
    });
    if (onChangeGalleryImages) onChangeGalleryImages(next, false);
    setEditingIdx(null);
  };

  const editingRaw = editingIdx !== null ? list[editingIdx] : null;
  const editingUrl = editingRaw ? (typeof editingRaw === 'string' ? editingRaw : editingRaw.url) : '';
  const { figureStyle: previewFigureStyle, imgStyle: previewImgStyle } = getArticleImageStyles(draftFrame);

  return (
    <div style={{ marginTop: '0.75rem' }}>
      <div style={{ fontSize: '0.725rem', fontWeight: '800', color: 'var(--text-subtle)', marginBottom: '0.45rem' }}>
        Article Images ({list.length}/{maxImages} — Click image to set as Top Head Image; use Resize / Crop on any image)
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))', gap: '0.55rem' }}>
        {normalizedItems.map(({ item, isHead, subNumber }, idx) => {
          const autoPara = subNumber;
          const afterParaValue = item.afterParagraph ? String(item.afterParagraph) : '';
          const sizeTag = item.size && item.size !== 'full' ? item.size.toUpperCase() : 'FULL';
          const fitTag = item.fit && item.fit !== 'natural' ? item.fit : 'NO CROP';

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
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'cover',
                    objectPosition: `${item.focalX ?? 50}% ${item.focalY ?? 50}%`,
                    cursor: 'pointer',
                    display: 'block'
                  }}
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

              <button
                type="button"
                onClick={() => openAdjustModal(idx, item)}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '0.35rem',
                  padding: '0.32rem 0.45rem',
                  fontSize: '0.72rem',
                  fontWeight: '700',
                  borderRadius: '3px',
                  border: '1px solid var(--border-medium)',
                  background: 'var(--bg-main)',
                  color: 'var(--text-main)',
                  cursor: 'pointer'
                }}
                title="Resize width, change aspect ratio, or set crop focus"
              >
                <Crop size={12} />
                <span>Resize / Crop ({sizeTag} · {fitTag})</span>
              </button>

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

      {editingIdx !== null && editingUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Image Resize and Crop Settings"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(0,0,0,0.68)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem'
          }}
        >
          <div style={{
            background: 'var(--bg-surface)',
            color: 'var(--text-main)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-md)',
            width: '100%',
            maxWidth: '580px',
            maxHeight: '90vh',
            overflowY: 'auto',
            padding: '1rem 1.15rem',
            boxShadow: 'var(--shadow-lg)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
              <strong style={{ fontSize: '0.95rem' }}>Image Size &amp; Crop Frame</strong>
              <button
                type="button"
                onClick={() => setEditingIdx(null)}
                style={{ background: 'transparent', border: 'none', color: 'var(--text-main)', cursor: 'pointer', padding: '4px' }}
                aria-label="Close"
              >
                <X size={18} />
              </button>
            </div>

            <div style={{
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border-medium)',
              borderRadius: 'var(--radius-sm)',
              padding: '0.75rem',
              marginBottom: '0.85rem'
            }}>
              <div style={{ ...previewFigureStyle, margin: '0 auto' }}>
                <img
                  src={editingUrl}
                  alt="Preview"
                  style={{ ...previewImgStyle, maxHeight: '280px' }}
                />
              </div>
            </div>

            <div style={{ marginBottom: '0.75rem' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: '800', marginBottom: '0.35rem', color: 'var(--text-subtle)' }}>
                1. Width / Size in Article
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {SIZE_OPTIONS.map((opt) => {
                  const active = draftFrame.size === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setDraftFrame(prev => ({ ...prev, size: opt.id }))}
                      style={{
                        padding: '0.38rem 0.65rem',
                        fontSize: '0.75rem',
                        fontWeight: '700',
                        borderRadius: '4px',
                        border: active ? '1px solid var(--accent-crimson)' : '1px solid var(--border-medium)',
                        background: active ? 'var(--accent-crimson)' : 'var(--bg-main)',
                        color: active ? '#FFFFFF' : 'var(--text-main)',
                        cursor: 'pointer'
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ marginBottom: '0.75rem' }}>
              <div style={{ fontSize: '0.75rem', fontWeight: '800', marginBottom: '0.35rem', color: 'var(--text-subtle)' }}>
                2. Frame / Crop Ratio
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {FIT_OPTIONS.map((opt) => {
                  const active = draftFrame.fit === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setDraftFrame(prev => ({ ...prev, fit: opt.id }))}
                      style={{
                        padding: '0.38rem 0.65rem',
                        fontSize: '0.75rem',
                        fontWeight: '700',
                        borderRadius: '4px',
                        border: active ? '1px solid var(--accent-crimson)' : '1px solid var(--border-medium)',
                        background: active ? 'var(--accent-crimson)' : 'var(--bg-main)',
                        color: active ? '#FFFFFF' : 'var(--text-main)',
                        cursor: 'pointer'
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {draftFrame.fit !== 'natural' && (
              <div style={{
                marginBottom: '0.85rem',
                padding: '0.65rem',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-medium)'
              }}>
                <div style={{ fontSize: '0.75rem', fontWeight: '800', marginBottom: '0.4rem', color: 'var(--text-subtle)' }}>
                  3. Crop Position (Keep Faces / Subject Visible)
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginBottom: '0.55rem' }}>
                  {FOCUS_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setDraftFrame(prev => ({ ...prev, focalX: p.x, focalY: p.y }))}
                      style={{
                        padding: '0.3rem 0.55rem',
                        fontSize: '0.72rem',
                        fontWeight: '700',
                        borderRadius: '4px',
                        border: '1px solid var(--border-medium)',
                        background: 'var(--bg-main)',
                        color: 'var(--text-main)',
                        cursor: 'pointer'
                      }}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem' }}>
                  <label style={{ fontSize: '0.72rem', fontWeight: '700' }}>
                    Vertical (Top-Bottom): {draftFrame.focalY}%
                    <input
                      type="range"
                      min="0"
                      max="100"
                      value={draftFrame.focalY}
                      onChange={(e) => setDraftFrame(prev => ({ ...prev, focalY: Number(e.target.value) }))}
                      style={{ width: '100%' }}
                    />
                  </label>
                  <label style={{ fontSize: '0.72rem', fontWeight: '700' }}>
                    Horizontal (Left-Right): {draftFrame.focalX}%
                    <input
                      type="range"
                      min="0"
                      max="100"
                      value={draftFrame.focalX}
                      onChange={(e) => setDraftFrame(prev => ({ ...prev, focalX: Number(e.target.value) }))}
                      style={{ width: '100%' }}
                    />
                  </label>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setEditingIdx(null)}
                style={{
                  padding: '0.45rem 0.85rem',
                  fontSize: '0.8rem',
                  fontWeight: '700',
                  borderRadius: '4px',
                  border: '1px solid var(--border-medium)',
                  background: 'var(--bg-main)',
                  color: 'var(--text-main)',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={applyAdjustModal}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.35rem',
                  padding: '0.45rem 0.95rem',
                  fontSize: '0.8rem',
                  fontWeight: '700',
                  borderRadius: '4px',
                  border: 'none',
                  background: 'var(--accent-crimson)',
                  color: '#FFFFFF',
                  cursor: 'pointer'
                }}
              >
                <Check size={14} />
                <span>Apply</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

import React, { useState } from 'react';
import { CheckCircle, Flame, Sparkles, XCircle, Clock, Edit3, Languages, Video, Play, X, ShieldCheck, FileText, ExternalLink, Volume2, Image as ImageIcon, Plus, Trash2, Save, Radio, Upload } from 'lucide-react';
import { SUPPORTED_LANGUAGES } from '../../services/translationService';
import { DEFAULT_NEWSROOM_CATEGORIES } from '../../services/taxonomyService';
import { uploadCompressedImageFile } from '../../services/mediaService';
import ArticleAudioGeneratorPanel from '../shared/ArticleAudioGeneratorPanel';
import SubImagesManager from '../shared/SubImagesManager';
import ArticleContentEditor from '../shared/ArticleContentEditor';

export default function EditorWorkspace({
  pendingArticles = [],
  publishedArticles = [],
  categories = DEFAULT_NEWSROOM_CATEGORIES,
  onApproveArticle,
  onRejectArticle,
  onSaveEditedArticle,
  onShowToast
}) {
  const initialArt = pendingArticles[0] || publishedArticles[0] || null;
  const [sidebarTab, setSidebarTab] = useState(pendingArticles.length > 0 ? 'pending' : 'published');
  const [selectedArticle, setSelectedArticle] = useState(initialArt);
  const [editedTitle, setEditedTitle] = useState(initialArt?.title || '');
  const [editedSubTitle, setEditedSubTitle] = useState(initialArt?.sub_title || '');
  const [editedSummary, setEditedSummary] = useState(initialArt?.summary || '');
  const [editedContent, setEditedContent] = useState(initialArt?.content || '');
  const [editedCategory, setEditedCategory] = useState(initialArt?.category || categories[0]?.name || 'India');
  const [editedTags, setEditedTags] = useState(
    Array.isArray(initialArt?.tags) ? initialArt.tags.join(', ') : (initialArt?.tags || '')
  );
  const [editedLanguage, setEditedLanguage] = useState(initialArt?.originalLanguage || 'hi');
  const [editedFormat, setEditedFormat] = useState(initialArt?.format || 'standard');
  const [editedLiveStatus, setEditedLiveStatus] = useState(initialArt?.live_status || 'active');
  const [editedVideoUrl, setEditedVideoUrl] = useState(initialArt?.video_url || '');
  const [editedImage, setEditedImage] = useState(initialArt?.featured_image || initialArt?.image || '');
  const [editedGalleryImages, setEditedGalleryImages] = useState(
    Array.isArray(initialArt?.gallery_images)
      ? initialArt.gallery_images.map(g => (typeof g === 'string' ? { url: g, caption: '', afterParagraph: '' } : g)).filter(g => g?.url)
      : []
  );
  const [editedImageCaption, setEditedImageCaption] = useState(initialArt?.image_caption || '');
  const [editedMediaCredits, setEditedMediaCredits] = useState(initialArt?.media_credits || 'PublicSpark Bureau');
  const [editedSources, setEditedSources] = useState(Array.isArray(initialArt?.sources) ? initialArt.sources : []);
  const [newSourceTitle, setNewSourceTitle] = useState('');
  const [newSourceType, setNewSourceType] = useState('Official Press Note');
  const [newSourceUrl, setNewSourceUrl] = useState('');
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [isSavingLive, setIsSavingLive] = useState(false);
  const [isBreaking, setIsBreaking] = useState(initialArt?.is_breaking || false);
  const [headlineSuggestions, setHeadlineSuggestions] = useState([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isRejectModalOpen, setIsRejectModalOpen] = useState(false);
  const [rejectionReason, setRejectionReason] = useState('');
  const [factCheckRating, setFactCheckRating] = useState(initialArt?.fact_check?.rating || 'Verified');
  const [factCheckDesk, setFactCheckDesk] = useState(initialArt?.fact_check?.desk || 'PublicSpark Fact Desk');

  const isSelectedPublished = Boolean(
    selectedArticle && !pendingArticles.some((p) => p.id === selectedArticle.id)
  );
  const visibleList = sidebarTab === 'pending' ? pendingArticles : publishedArticles;

  // Select article to review or edit
  const handleSelectArticle = (art) => {
    setSelectedArticle(art);
    setEditedTitle(art.title || '');
    setEditedSubTitle(art.sub_title || '');
    setEditedSummary(art.summary || '');
    setEditedContent(art.content || '');
    setEditedCategory(art.category || categories[0]?.name || 'India');
    setEditedTags(Array.isArray(art.tags) ? art.tags.join(', ') : (art.tags || ''));
    setEditedLanguage(art.originalLanguage || 'hi');
    setEditedFormat(art.format || (art.video_url ? 'video' : 'standard'));
    setEditedLiveStatus(art.live_status || 'active');
    setEditedVideoUrl(art.video_url || '');
    setEditedImage(art.featured_image || art.image || '');
    setEditedGalleryImages(
      Array.isArray(art.gallery_images)
        ? art.gallery_images.map(g => (typeof g === 'string' ? { url: g, caption: '', afterParagraph: '' } : g)).filter(g => g?.url)
        : []
    );
    setEditedImageCaption(art.image_caption || '');
    setEditedMediaCredits(art.media_credits || 'PublicSpark Bureau');
    setEditedSources(Array.isArray(art.sources) ? art.sources : []);
    setIsBreaking(art.is_breaking || false);
    setFactCheckRating(art.fact_check?.rating || 'Verified');
    setFactCheckDesk(art.fact_check?.desk || 'PublicSpark Fact Desk');
    setHeadlineSuggestions([]);
  };

  const buildEditedPayload = () => {
    const selectedCat = categories.find(c => c.name.toLowerCase() === String(editedCategory || '').toLowerCase());
    const category_slug = selectedCat ? selectedCat.slug : String(editedCategory || 'india').toLowerCase().replace(/\s+/g, '-');
    const cleanImg = String(editedImage || '').trim();
    const cleanVideo = String(editedVideoUrl || '').trim() || null;
    const cleanTags = String(editedTags || '').split(',').map(s => s.trim()).filter(Boolean);
    const finalFactCheck = {
      verified: true,
      rating: factCheckRating || 'Verified',
      desk: factCheckDesk || 'PublicSpark Fact Desk',
      claim: selectedArticle?.fact_check?.claim || 'Verified against institutional statements and reporter ground dispatches.',
      verified_at: selectedArticle?.fact_check?.verified_at || 'Just now',
      methodology: 'Cross-verified by Editor Desk in accordance with Press Council of India standards.'
    };
    return {
      ...selectedArticle,
      title: editedTitle.trim() || selectedArticle.title,
      sub_title: editedSubTitle.trim(),
      summary: editedSummary.trim() || editedContent.slice(0, 160),
      content: editedContent,
      category: editedCategory || selectedArticle.category,
      category_slug,
      tags: cleanTags,
      originalLanguage: editedLanguage || 'hi',
      format: editedFormat || (cleanVideo ? 'video' : 'standard'),
      live_status: editedFormat === 'live' ? (editedLiveStatus || 'active') : null,
      video_url: cleanVideo,
      featured_image: cleanImg,
      image: cleanImg,
      gallery_images: editedGalleryImages,
      image_caption: editedImageCaption.trim(),
      media_credits: editedMediaCredits.trim() || 'PublicSpark Bureau',
      is_breaking: isBreaking,
      fact_check: finalFactCheck,
      sources: editedSources
    };
  };

  const handleImageFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsUploadingImage(true);
    try {
      const res = await uploadCompressedImageFile(file, selectedArticle?.id || 'editor');
      if (res?.url) {
        if (!editedImage) {
          setEditedImage(res.url);
        }
        setEditedGalleryImages(prev => {
          const base = prev.length === 0 && editedImage ? [{ url: editedImage, caption: editedImageCaption || '', afterParagraph: '' }] : prev;
          if (base.some(g => g.url === res.url)) return base;
          return [...base, { url: res.url, caption: '', afterParagraph: '' }].slice(0, 10);
        });
        if (onShowToast) onShowToast('Image uploaded to ImgBB and attached to story.');
      }
    } catch (err) {
      if (onShowToast) onShowToast(`Image upload failed: ${err.message}`);
    } finally {
      setIsUploadingImage(false);
      e.target.value = '';
    }
  };

  const handleAddSource = () => {
    if (!newSourceTitle.trim()) return;
    setEditedSources(prev => [
      ...prev,
      { title: newSourceTitle.trim(), type: newSourceType, url: newSourceUrl.trim() }
    ]);
    setNewSourceTitle('');
    setNewSourceUrl('');
  };

  const handleRemoveSource = (idx) => {
    setEditedSources(prev => prev.filter((_, i) => i !== idx));
  };

  // Editorial Headline Assistance
  const handleGenerateHeadlines = () => {
    setIsGenerating(true);
    setTimeout(() => {
      setIsGenerating(false);
      const baseTitle = editedTitle || selectedArticle.title;
      setHeadlineSuggestions([
        `Top Story: ${baseTitle} — Key Takeaways & Impact`,
        `BREAKING: ${baseTitle.split(':')[0] || baseTitle}`,
        `In-Depth Report: ${baseTitle}`
      ]);
    }, 500);
  };

  const handleApprove = () => {
    if (!selectedArticle) return;
    const payload = buildEditedPayload();
    onApproveArticle(selectedArticle.id, payload, isBreaking, editedLanguage, payload.fact_check, editedSources);
    setSelectedArticle(null);
    setHeadlineSuggestions([]);
  };

  const handleSavePublished = async () => {
    if (!selectedArticle || !onSaveEditedArticle) return;
    setIsSavingLive(true);
    try {
      const payload = buildEditedPayload();
      const ok = await onSaveEditedArticle(payload);
      if (ok) setSelectedArticle(payload);
    } finally {
      setIsSavingLive(false);
    }
  };

  return (
    <div className="container" style={{ padding: 'clamp(0.75rem, 2.5vw, 2rem) clamp(0.65rem, 2vw, 1.25rem)', boxSizing: 'border-box' }}>
      {/* Editor Header */}
      <div className="workspace-header" style={{ padding: 'clamp(0.85rem, 2vw, 1.25rem)', borderRadius: 'var(--radius-md)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 className="workspace-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <CheckCircle color="var(--accent-emerald)" /> Editorial Desk
            </h2>
            <p style={{ color: 'var(--text-subtle)', fontSize: '0.875rem', marginTop: '0.2rem' }}>
              Review reporter submissions, refine headlines, mark breaking news, and publish stories.
            </p>
          </div>
          <div style={{ background: 'var(--accent-emerald-bg, rgba(16, 185, 129, 0.12))', color: 'var(--accent-emerald)', border: '1px solid var(--accent-emerald)', padding: '0.4rem 0.8rem', borderRadius: 'var(--radius-sm)', fontSize: '0.8rem', fontWeight: '700' }}>
            Queue: {pendingArticles.length} Stories Awaiting Review
          </div>
        </div>
      </div>

      <div className="workspace-grid">
        {/* Submissions & Audio Queue List */}
        <div className="workspace-sidebar">
          <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.75rem' }}>
            <button
              type="button"
              onClick={() => setSidebarTab('pending')}
              style={{
                flex: 1,
                minHeight: '36px',
                padding: '0.4rem 0.5rem',
                fontSize: '0.75rem',
                fontWeight: '800',
                borderRadius: 'var(--radius-sm)',
                border: `1px solid ${sidebarTab === 'pending' ? 'var(--accent-crimson)' : 'var(--border-medium)'}`,
                background: sidebarTab === 'pending' ? 'var(--accent-crimson)' : 'var(--bg-surface)',
                color: sidebarTab === 'pending' ? '#FFFFFF' : 'var(--text-main)',
                cursor: 'pointer'
              }}
            >
              Pending ({pendingArticles.length})
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab('published')}
              style={{
                flex: 1,
                minHeight: '36px',
                padding: '0.4rem 0.5rem',
                fontSize: '0.75rem',
                fontWeight: '800',
                borderRadius: 'var(--radius-sm)',
                border: `1px solid ${sidebarTab === 'published' ? '#0E2A47' : 'var(--border-medium)'}`,
                background: sidebarTab === 'published' ? '#0E2A47' : 'var(--bg-surface)',
                color: sidebarTab === 'published' ? '#FFFFFF' : 'var(--text-main)',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.3rem'
              }}
            >
              <Volume2 size={13} /> Published ({publishedArticles.length})
            </button>
          </div>
          {visibleList.length === 0 ? (
            <div style={{ 
              fontSize: '0.85rem', 
              color: 'var(--text-subtle)', 
              padding: '2rem 1rem', 
              textAlign: 'center', 
              background: 'var(--bg-surface)', 
              borderRadius: 'var(--radius-sm)', 
              border: '1px solid var(--border-light)' 
            }}>
              <CheckCircle size={24} color="var(--accent-emerald)" style={{ margin: '0 auto 0.5rem auto' }} />
              <div style={{ fontWeight: '700', color: 'var(--text-main)', marginBottom: '0.2rem' }}>
                {sidebarTab === 'pending' ? 'Review Queue Clear' : 'No Published Stories Yet'}
              </div>
              <div>
                {sidebarTab === 'pending'
                  ? 'All reporter submissions have been reviewed. Switch to Published tab to pre-generate HI/EN audio.'
                  : 'Published stories will appear here for sequential audio generation.'}
              </div>
            </div>
          ) : (
            visibleList.map((art) => (
              <div 
                key={art.id} 
                onClick={() => handleSelectArticle(art)}
                style={{ 
                  padding: '0.85rem', 
                  borderRadius: 'var(--radius-sm)', 
                  border: '1px solid var(--border-light)', 
                  marginBottom: '0.5rem', 
                  cursor: 'pointer',
                  backgroundColor: selectedArticle?.id === art.id ? 'var(--bg-secondary)' : 'var(--bg-surface)',
                  borderLeft: selectedArticle?.id === art.id ? '3px solid var(--accent-crimson)' : '1px solid var(--border-light)'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--accent-crimson)', fontWeight: '700', textTransform: 'uppercase' }}>
                    {art.category}
                  </div>
                  {art.video_url && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', background: 'var(--accent-crimson)', color: '#fff', fontSize: '0.6rem', fontWeight: '800', padding: '1px 4px', borderRadius: '2px' }}>
                      <Play size={8} fill="#fff" /> Video
                    </span>
                  )}
                </div>
                <div style={{ fontWeight: '700', fontSize: '0.9rem', margin: '0.2rem 0 0.4rem 0', lineHeight: '1.3' }}>
                  {art.title}
                </div>
                <div style={{ fontSize: '0.75rem', color: 'var(--text-subtle)' }}>
                  By {art.author?.name || 'Reporter'} {art.author?.email ? `(${art.author.email})` : ''} • {art.published_at}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Selected Article Inspection & Action Panel */}
        <div style={{ minWidth: 0 }}>
          {selectedArticle ? (
            <div style={{ background: 'var(--bg-surface)', padding: 'clamp(0.9rem, 2.5vw, 1.75rem)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-light)', minWidth: 0 }}>
              {/* Category & Status */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                <span className="story-category-tag">{selectedArticle.category}</span>
                <span className="badge badge-live" style={isSelectedPublished ? { background: '#DCFCE7', color: '#166534', borderColor: '#86EFAC' } : undefined}>
                  {isSelectedPublished ? <CheckCircle size={12} /> : <Clock size={12} />}
                  {isSelectedPublished ? 'Published Live Story' : 'Pending Approval'}
                </span>
              </div>

              {/* Attached Video Coverage Indicator */}
              {selectedArticle.video_url && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', marginBottom: '1.25rem', background: 'rgba(239, 68, 68, 0.08)', padding: '0.75rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid rgba(239, 68, 68, 0.2)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', fontWeight: '700', color: 'var(--accent-crimson)' }}>
                    <Video size={16} /> Attached YouTube Coverage
                  </div>
                  <a 
                    href={selectedArticle.video_url} 
                    target="_blank" 
                    rel="noopener noreferrer" 
                    style={{ fontSize: '0.75rem', color: 'var(--accent-crimson)', textDecoration: 'underline', fontWeight: '700' }}
                  >
                    View Original Video ↗
                  </a>
                </div>
              )}

              {/* Original / Source Language Selector */}
              <div style={{ marginBottom: '1.25rem', background: 'var(--bg-secondary)', padding: '0.75rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)' }}>
                <label style={{ display: 'block', fontWeight: '800', fontSize: '0.85rem', marginBottom: '0.35rem', color: 'var(--text-main)' }}>
                  लेखन की मूल भाषा (Article Source Language)
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <Languages size={17} color="var(--accent-indigo)" />
                    <select
                      value={editedLanguage}
                      onChange={(e) => setEditedLanguage(e.target.value)}
                      style={{ padding: '0.45rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.875rem', fontWeight: '700', background: 'var(--bg-surface)', color: 'var(--text-main)' }}
                    >
                      {SUPPORTED_LANGUAGES.map(lang => (
                        <option key={lang.code} value={lang.code}>
                          {lang.native} ({lang.name})
                        </option>
                      ))}
                    </select>
                  </div>
                  <span style={{ fontSize: '0.775rem', color: 'var(--text-subtle)' }}>
                    (डाउनस्ट्रीम अनुवाद और आवाज़ इसी मूल भाषा के आधार पर होगी)
                  </span>
                </div>
              </div>

              {/* Editable Headline */}
              <div style={{ marginBottom: '1.25rem' }}>
                <label style={{ display: 'block', fontWeight: '700', fontSize: '0.85rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                  Editorial Headline Adjustment
                </label>
                <input 
                  type="text" 
                  value={editedTitle} 
                  onChange={(e) => setEditedTitle(e.target.value)}
                  style={{ width: '100%', padding: '0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontFamily: 'var(--font-serif)', fontSize: '1.25rem', fontWeight: '700' }}
                />
              </div>

              {/* Headline Assistant Box */}
              <div style={{ background: 'var(--bg-secondary)', padding: '1rem', borderRadius: 'var(--radius-sm)', marginBottom: '1.5rem', border: '1px solid var(--border-medium)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                  <span style={{ fontSize: '0.85rem', fontWeight: '800', display: 'flex', alignItems: 'center', gap: '0.4rem', color: 'var(--accent-amber)' }}>
                    <Sparkles size={16} /> Headline Suggestions
                  </span>
                  <button 
                    onClick={handleGenerateHeadlines} 
                    className="btn btn-outline" 
                    style={{ padding: '0.25rem 0.6rem', fontSize: '0.75rem' }}
                    disabled={isGenerating}
                  >
                    {isGenerating ? 'Generating...' : 'Suggest Variations'}
                  </button>
                </div>

                {headlineSuggestions.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginTop: '0.5rem' }}>
                    <div style={{ fontSize: '0.75rem', fontWeight: '600', color: 'var(--text-subtle)' }}>Click to apply alternative headline:</div>
                    {headlineSuggestions.map((sug, idx) => (
                      <button 
                        key={idx} 
                        onClick={() => setEditedTitle(sug)}
                        style={{ textAlign: 'left', background: 'var(--bg-surface)', padding: '0.4rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-light)', fontSize: '0.85rem', fontWeight: '600', cursor: 'pointer' }}
                      >
                        {sug}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Editable Sub-Title / Highlights & Summary */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem', marginBottom: '1.25rem' }}>
                <div>
                  <label style={{ display: 'block', fontWeight: '700', fontSize: '0.85rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                    Sub-headline / Highlight (उप-शीर्षक)
                  </label>
                  <input
                    type="text"
                    value={editedSubTitle}
                    onChange={(e) => setEditedSubTitle(e.target.value)}
                    placeholder="Optional sub-headline..."
                    style={{ width: '100%', padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontWeight: '700', fontSize: '0.85rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                    Category (श्रेणी)
                  </label>
                  <select
                    value={editedCategory}
                    onChange={(e) => setEditedCategory(e.target.value)}
                    style={{ width: '100%', padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.9rem', fontWeight: '600', background: 'var(--bg-surface)', color: 'var(--text-main)' }}
                  >
                    {categories.map((cat) => (
                      <option key={cat.slug || cat.name} value={cat.name}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem', marginBottom: '1.25rem' }}>
                <div>
                  <label style={{ display: 'block', fontWeight: '700', fontSize: '0.85rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                    Summary / Lead (सारांश)
                  </label>
                  <textarea
                    rows={2}
                    value={editedSummary}
                    onChange={(e) => setEditedSummary(e.target.value)}
                    placeholder="Short 1-2 line summary for homepage cards..."
                    style={{ width: '100%', padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.9rem', resize: 'vertical' }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontWeight: '700', fontSize: '0.85rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                    Tags (टैग्स - comma separated)
                  </label>
                  <input
                    type="text"
                    value={editedTags}
                    onChange={(e) => setEditedTags(e.target.value)}
                    placeholder="News, Ground Report, Verified"
                    style={{ width: '100%', padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.9rem' }}
                  />
                </div>
              </div>

              {/* Story Format, Live Status & Video URL */}
              <div style={{ background: 'var(--bg-secondary)', padding: '0.9rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', marginBottom: '1.25rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.85rem' }}>
                  <div>
                    <label style={{ display: 'block', fontWeight: '700', fontSize: '0.8rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                      Story Format
                    </label>
                    <select
                      value={editedFormat}
                      onChange={(e) => setEditedFormat(e.target.value)}
                      style={{ width: '100%', padding: '0.5rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.85rem', fontWeight: '600', background: 'var(--bg-surface)', color: 'var(--text-main)' }}
                    >
                      <option value="standard">Standard News</option>
                      <option value="live">LIVE Blog</option>
                      <option value="video">Video Coverage</option>
                    </select>
                  </div>

                  {editedFormat === 'live' && (
                    <div>
                      <label style={{ display: 'block', fontWeight: '700', fontSize: '0.8rem', marginBottom: '0.3rem', color: '#DC2626' }}>
                        <Radio size={13} style={{ verticalAlign: 'middle' }} /> LIVE Status
                      </label>
                      <select
                        value={editedLiveStatus}
                        onChange={(e) => setEditedLiveStatus(e.target.value)}
                        style={{ width: '100%', padding: '0.5rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid #FCA5A5', fontSize: '0.85rem', fontWeight: '700', background: '#FFFFFF', color: '#991B1B' }}
                      >
                        <option value="active">Active (Live Now)</option>
                        <option value="concluded">Concluded (Ended)</option>
                      </select>
                    </div>
                  )}

                  <div>
                    <label style={{ display: 'block', fontWeight: '700', fontSize: '0.8rem', marginBottom: '0.3rem', color: 'var(--text-subtle)' }}>
                      YouTube / Video URL (Optional)
                    </label>
                    <input
                      type="url"
                      value={editedVideoUrl}
                      onChange={(e) => setEditedVideoUrl(e.target.value)}
                      placeholder="https://youtube.com/watch?v=..."
                      style={{ width: '100%', padding: '0.5rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.85rem' }}
                    />
                  </div>
                </div>
              </div>

              {/* Cover Image, Upload & Credits */}
              <div style={{ background: 'var(--bg-secondary)', padding: '0.9rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', marginBottom: '1.25rem' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: '800', fontSize: '0.85rem', marginBottom: '0.5rem', color: 'var(--text-main)' }}>
                  <ImageIcon size={16} color="var(--accent-crimson)" /> Cover Photo / Featured Image
                </label>
                <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '0.65rem' }}>
                  <input
                    type="url"
                    value={editedImage}
                    onChange={(e) => setEditedImage(e.target.value)}
                    placeholder="https://i.ibb.co/..."
                    style={{ flex: 1, minWidth: '200px', padding: '0.5rem 0.7rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.85rem' }}
                  />
                  <label
                    className="btn btn-outline"
                    style={{ minHeight: '38px', padding: '0.4rem 0.85rem', fontSize: '0.8rem', cursor: isUploadingImage ? 'wait' : 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                  >
                    <Upload size={14} /> {isUploadingImage ? 'Uploading...' : 'Upload Photo'}
                    <input type="file" accept="image/*" onChange={handleImageFileUpload} disabled={isUploadingImage} style={{ display: 'none' }} />
                  </label>
                </div>
                {editedImage && (
                  <div style={{ marginBottom: '0.65rem' }}>
                    <img
                      src={editedImage}
                      alt="Story preview"
                      style={{ maxHeight: '140px', maxWidth: '100%', borderRadius: '6px', objectFit: 'cover', border: '1px solid var(--border-light)' }}
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  </div>
                )}
                <SubImagesManager
                  featuredImage={editedImage}
                  galleryImages={editedGalleryImages}
                  onSetFeaturedImage={(url) => setEditedImage(url)}
                  onChangeGalleryImages={(next, removedHead) => {
                    setEditedGalleryImages(next);
                    if (removedHead) {
                      setEditedImage(next[0]?.url || '');
                    }
                  }}
                />
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.65rem' }}>
                  <input
                    type="text"
                    value={editedImageCaption}
                    onChange={(e) => setEditedImageCaption(e.target.value)}
                    placeholder="Photo Caption (Optional)"
                    style={{ width: '100%', padding: '0.45rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.82rem' }}
                  />
                  <input
                    type="text"
                    value={editedMediaCredits}
                    onChange={(e) => setEditedMediaCredits(e.target.value)}
                    placeholder="Photo Credit (e.g. PublicSpark Bureau)"
                    style={{ width: '100%', padding: '0.45rem 0.65rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.82rem' }}
                  />
                </div>
              </div>

              {/* Breaking News Toggle */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '1.5rem', background: 'var(--accent-crimson-bg)', padding: '0.8rem 1rem', borderRadius: 'var(--radius-sm)' }}>
                <input 
                  type="checkbox" 
                  id="breakingToggle" 
                  checked={isBreaking} 
                  onChange={(e) => setIsBreaking(e.target.checked)}
                  style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                />
                <label htmlFor="breakingToggle" style={{ fontWeight: '700', fontSize: '0.9rem', color: 'var(--accent-crimson)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <Flame size={16} /> Mark Story as BREAKING NEWS (Publish to Homepage Ticker)
                </label>
              </div>

              {/* Editable Full Story Body */}
              <div style={{ marginBottom: '1.5rem' }}>
                <label style={{ display: 'block', fontSize: '0.9rem', fontWeight: '700', marginBottom: '0.45rem', color: 'var(--text-main)' }}>
                  Full Article Body (पूरा समाचार संपादित करें):
                </label>
                <ArticleContentEditor
                  rows={14}
                  value={editedContent}
                  onChange={(e) => setEditedContent(e.target.value)}
                  style={{ width: '100%', minHeight: '320px', padding: '0.85rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-medium)', fontSize: '0.95rem', lineHeight: '1.65', resize: 'vertical', background: 'var(--bg-primary)', color: 'var(--text-main)' }}
                />
              </div>

              {/* Task 25: Editorial Fact-Check Verification & Sources Review */}
              <div style={{
                marginBottom: '1.5rem',
                background: '#F8FAFC',
                border: '1px solid #CBD5E1',
                padding: '1.1rem',
                borderRadius: 'var(--radius-sm)'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.65rem', borderBottom: '1px solid #E2E8F0', paddingBottom: '0.5rem' }}>
                  <ShieldCheck size={18} color="#059669" />
                  <h4 style={{ margin: 0, fontSize: '0.92rem', fontWeight: '900', color: '#0F172A', textTransform: 'uppercase', letterSpacing: '0.02em' }}>
                    Editorial Fact-Check Certification & Sources (सत्यापन प्रमाणन)
                  </h4>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem', marginBottom: '0.75rem' }}>
                  <div>
                    <label style={{ fontSize: '0.75rem', fontWeight: '800', display: 'block', marginBottom: '0.25rem', color: '#334155' }}>
                      Editorial Verification Rating
                    </label>
                    <select
                      value={factCheckRating}
                      onChange={(e) => setFactCheckRating(e.target.value)}
                      style={{ width: '100%', padding: '0.5rem', borderRadius: '4px', border: '1px solid #94A3B8', fontSize: '0.82rem', fontWeight: '700', background: '#FFFFFF' }}
                    >
                      <option value="Verified">Verified (प्रमाणित तथ्य)</option>
                      <option value="Official Statement">Official Statement (आधिकारिक बयान)</option>
                      <option value="Government Gazette">Government Gazette (राजपत्र अधिसूचना)</option>
                      <option value="Ground Report">Ground Report (मैदानी जांच)</option>
                      <option value="Under Review">Under Review (समीक्षाधीन)</option>
                    </select>
                  </div>

                  <div>
                    <label style={{ fontSize: '0.75rem', fontWeight: '800', display: 'block', marginBottom: '0.25rem', color: '#334155' }}>
                      Certified By Desk / Bureau
                    </label>
                    <input
                      type="text"
                      value={factCheckDesk}
                      onChange={(e) => setFactCheckDesk(e.target.value)}
                      style={{ width: '100%', padding: '0.5rem', borderRadius: '4px', border: '1px solid #94A3B8', fontSize: '0.82rem', background: '#FFFFFF' }}
                    />
                  </div>
                </div>

                {/* Editable primary sources */}
                <div style={{ borderTop: '1px dashed #CBD5E1', paddingTop: '0.65rem' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: '800', color: '#0E2A47', display: 'flex', alignItems: 'center', gap: '0.35rem', marginBottom: '0.4rem' }}>
                    <FileText size={14} /> Attached Primary Sources ({editedSources.length})
                  </span>
                  {editedSources.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', marginBottom: '0.6rem' }}>
                      {editedSources.map((src, idx) => (
                        <div key={idx} style={{ background: '#FFFFFF', padding: '0.45rem 0.65rem', borderRadius: '4px', border: '1px solid #E2E8F0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.78rem', gap: '0.5rem' }}>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <span style={{ fontWeight: '800', color: '#1E40AF', marginRight: '0.4rem' }}>[{src.type || 'Source'}]</span>
                            <span style={{ fontWeight: '700' }}>{src.title}</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                            {src.url && (
                              <a href={src.url} target="_blank" rel="noopener noreferrer" style={{ color: '#2563EB', display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                                <span>Link</span> <ExternalLink size={12} />
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRemoveSource(idx)}
                              style={{ background: 'none', border: 'none', color: '#DC2626', cursor: 'pointer', padding: '0.2rem' }}
                              title="Remove source"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: '0.75rem', color: '#64748B', fontStyle: 'italic', marginBottom: '0.6rem' }}>
                      No custom sources attached yet. Add official citations below if needed.
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <select
                      value={newSourceType}
                      onChange={(e) => setNewSourceType(e.target.value)}
                      style={{ padding: '0.4rem', borderRadius: '4px', border: '1px solid #CBD5E1', fontSize: '0.75rem', background: '#FFFFFF' }}
                    >
                      <option value="Official Press Note">Official Press Note</option>
                      <option value="Government Gazette">Government Gazette</option>
                      <option value="Court Order">Court Order</option>
                      <option value="Ground Dispatch">Ground Dispatch</option>
                    </select>
                    <input
                      type="text"
                      value={newSourceTitle}
                      onChange={(e) => setNewSourceTitle(e.target.value)}
                      placeholder="Source title..."
                      style={{ flex: 1, minWidth: '140px', padding: '0.4rem 0.55rem', borderRadius: '4px', border: '1px solid #CBD5E1', fontSize: '0.78rem' }}
                    />
                    <input
                      type="url"
                      value={newSourceUrl}
                      onChange={(e) => setNewSourceUrl(e.target.value)}
                      placeholder="Reference URL (optional)"
                      style={{ flex: 1, minWidth: '140px', padding: '0.4rem 0.55rem', borderRadius: '4px', border: '1px solid #CBD5E1', fontSize: '0.78rem' }}
                    />
                    <button
                      type="button"
                      onClick={handleAddSource}
                      className="btn btn-outline"
                      style={{ minHeight: '32px', padding: '0.3rem 0.65rem', fontSize: '0.75rem' }}
                    >
                      <Plus size={13} /> Add
                    </button>
                  </div>
                </div>
              </div>

              {/* Task 44.6 Subtopic C: Sequential 1-by-1 Article Audio Generator (HI + EN) */}
              <ArticleAudioGeneratorPanel
                article={{
                  ...selectedArticle,
                  title: editedTitle || selectedArticle.title,
                  content: editedContent || selectedArticle.content,
                  originalLanguage: editedLanguage || selectedArticle.originalLanguage
                }}
                onAudioGenerated={(res) => {
                  if (onShowToast && res?.success) {
                    onShowToast(`Audio generated and cached in D1 shards (HI & EN) for "${editedTitle || selectedArticle.title}".`);
                  }
                }}
              />

              {/* Action Approval / Save Buttons */}
              {!isSelectedPublished ? (
                <div style={{ display: 'flex', gap: '1rem', borderTop: '1px solid var(--border-light)', paddingTop: '1.25rem', flexWrap: 'wrap' }}>
                  <button 
                    onClick={handleApprove} 
                    className="btn btn-primary" 
                    style={{ minHeight: '44px', padding: '0.7rem 1.4rem', backgroundColor: 'var(--accent-emerald)' }}
                  >
                    <CheckCircle size={16} /> Approve & Publish Story Immediately
                  </button>
                  <button 
                    onClick={() => setIsRejectModalOpen(true)} 
                    className="btn btn-outline" 
                    style={{ minHeight: '44px', padding: '0.7rem 1.2rem', color: 'var(--accent-crimson)', borderColor: 'var(--accent-crimson)' }}
                  >
                    <XCircle size={16} /> Request Changes / Reject
                  </button>
                </div>
              ) : (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', borderTop: '1px solid var(--border-light)', paddingTop: '1.25rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={handleSavePublished}
                    disabled={isSavingLive}
                    className="btn btn-primary"
                    style={{ minHeight: '44px', padding: '0.7rem 1.4rem', backgroundColor: 'var(--accent-crimson)' }}
                  >
                    <Save size={16} /> {isSavingLive ? 'Saving Changes...' : 'Save & Update Live Story'}
                  </button>
                  <span style={{ fontSize: '0.8rem', color: 'var(--text-subtle)', fontWeight: '600' }}>
                    Edits immediately sync to the live portal &amp; D1 database.
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div style={{ background: 'var(--bg-surface)', padding: '3.5rem 2rem', borderRadius: 'var(--radius-md)', textAlign: 'center', border: '1px solid var(--border-light)' }}>
              <div style={{ display: 'inline-flex', padding: '0.75rem', borderRadius: '50%', background: 'rgba(197, 34, 31, 0.08)', color: 'var(--accent-crimson)', marginBottom: '1rem' }}>
                <Edit3 size={28} />
              </div>
              <h3 style={{ fontSize: '1.2rem', fontWeight: '800', color: 'var(--text-main)', marginBottom: '0.4rem', fontFamily: 'var(--font-serif)' }}>
                Editorial Review Desk
              </h3>
              <p style={{ fontSize: '0.875rem', color: 'var(--text-muted)', maxWidth: '420px', margin: '0 auto' }}>
                Select any pending story from the left queue to inspect facts, fine-tune headlines, review video/media, and approve for instant publication.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Editorial Rejection & Changes Request Modal */}
      {isRejectModalOpen && selectedArticle && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(14, 42, 71, 0.75)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 10050,
          padding: '1rem'
        }}>
          <div style={{
            background: '#FFFFFF',
            borderRadius: '4px',
            border: '1px solid var(--border-medium)',
            width: '100%',
            maxWidth: '560px',
            padding: '1.5rem',
            boxShadow: '0 20px 40px rgba(0,0,0,0.25)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid var(--border-medium)', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: '800', color: 'var(--accent-crimson)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <XCircle size={18} /> Request Changes / Reject Submission
              </h3>
              <button
                type="button"
                onClick={() => { setIsRejectModalOpen(false); setRejectionReason(''); }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-subtle)' }}
              >
                <X size={18} />
              </button>
            </div>

            <p style={{ fontSize: '0.875rem', color: 'var(--text-muted)', marginBottom: '0.75rem' }}>
              Story: <strong>"{selectedArticle.title}"</strong>
            </p>

            <div style={{ marginBottom: '1rem' }}>
              <label style={{ fontSize: '0.85rem', fontWeight: '700', display: 'block', marginBottom: '0.35rem' }}>
                Feedback & Reason for Reporter:
              </label>
              <textarea
                value={rejectionReason}
                onChange={(e) => setRejectionReason(e.target.value)}
                placeholder="Specify what needs correction (e.g. Please verify source, add police quote, rewrite headline...)"
                rows={4}
                style={{
                  width: '100%',
                  padding: '0.65rem',
                  borderRadius: '4px',
                  border: '1px solid var(--border-medium)',
                  fontSize: '16px',
                  boxSizing: 'border-box'
                }}
              />
            </div>

            {/* Quick Presets */}
            <div style={{ marginBottom: '1.25rem' }}>
              <span style={{ fontSize: '0.75rem', fontWeight: '700', color: 'var(--text-subtle)', display: 'block', marginBottom: '0.35rem' }}>
                Quick Presets:
              </span>
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                {[
                  'Fact verification needed from official sources',
                  'Headline needs revision to reflect balanced reporting',
                  'Please provide primary source quotes and witness accounts',
                  'Spelling, grammar or formatting corrections required'
                ].map((preset, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setRejectionReason(preset)}
                    style={{
                      fontSize: '0.72rem',
                      fontWeight: '600',
                      padding: '0.2rem 0.5rem',
                      borderRadius: '3px',
                      border: '1px solid var(--border-medium)',
                      background: 'var(--bg-secondary)',
                      cursor: 'pointer'
                    }}
                  >
                    + {preset}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem' }}>
              <button
                type="button"
                onClick={() => { setIsRejectModalOpen(false); setRejectionReason(''); }}
                className="btn btn-outline"
                style={{ minHeight: '36px', padding: '0.5rem 1rem', fontSize: '0.85rem' }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  onRejectArticle(selectedArticle.id, rejectionReason.trim() || 'Editorial review requested changes before publication.');
                  setIsRejectModalOpen(false);
                  setRejectionReason('');
                  setSelectedArticle(null);
                }}
                className="btn"
                style={{
                  minHeight: '36px',
                  padding: '0.5rem 1.25rem',
                  fontSize: '0.85rem',
                  fontWeight: '800',
                  background: '#DC2626',
                  color: '#FFFFFF',
                  borderRadius: '4px',
                  cursor: 'pointer'
                }}
              >
                Confirm Rejection & Send Feedback
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

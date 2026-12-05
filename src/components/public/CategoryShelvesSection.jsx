import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ArrowRight, Clock, Volume2, Pause, Play, Radio, Newspaper, BookOpen, ChevronLeft, ChevronRight } from 'lucide-react';
import { t, translateCategoryName } from '../../services/uiTranslations';
import { calculateReadingTime } from '../../utils/readingTime';
import { formatPublishedTime } from '../../utils/dateFormatter';
import ArticleLink from '../common/ArticleLink';

function CategoryShelfItem({
  cat,
  currentLanguage,
  onSelectArticle,
  onSelectCategory,
  onQuickAudioRead,
  playingArticleId,
  onStatusReport
}) {
  const [shelfArticles, setShelfArticles] = useState(null); // null = loading, [] = loaded & empty
  const [showSkeleton, setShowSkeleton] = useState(false);
  const railRef = useRef(null);

  useEffect(() => {
    if (!cat?.slug) return;
    const controller = new AbortController();
    setShelfArticles(null);
    setShowSkeleton(false);

    const skeletonTimer = setTimeout(() => {
      setShowSkeleton(true);
    }, 150);

    const langQuery = currentLanguage && currentLanguage !== 'hi'
      ? `&lang=${encodeURIComponent(currentLanguage)}`
      : '';
    fetch(`/api/articles?category=${encodeURIComponent(cat.slug)}&limit=12${langQuery}`, {
      signal: controller.signal
    })
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (controller.signal.aborted) return;
        const cleanList = Array.isArray(data)
          ? data.filter((art) => art && (art.status === 'published' || !art.status))
          : [];
        setShelfArticles(cleanList);
        onStatusReport(cat.slug, cleanList.length);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        setShelfArticles([]);
        onStatusReport(cat.slug, 0);
      })
      .finally(() => {
        clearTimeout(skeletonTimer);
        if (!controller.signal.aborted) {
          setShowSkeleton(false);
        }
      });

    return () => {
      clearTimeout(skeletonTimer);
      controller.abort();
    };
  }, [cat?.slug, currentLanguage, onStatusReport]);

  const handleScrollRail = (direction) => {
    const el = railRef.current;
    if (el) {
      const scrollDistance = Math.max(el.clientWidth * 0.75, 280);
      el.scrollBy({
        left: direction === 'left' ? -scrollDistance : scrollDistance,
        behavior: 'smooth'
      });
    }
  };

  if (shelfArticles === null) {
    if (!showSkeleton) {
      return <div className="newsroom-library-shelf" style={{ minHeight: '240px' }} aria-hidden="true" />;
    }
    return (
      <div className="newsroom-library-shelf" aria-busy="true" aria-label={`Loading ${cat.name}`}>
        <div className="library-shelf-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <span className="library-shelf-accent-bar" aria-hidden="true" />
            <div className="ps-skeleton-block" style={{ width: '130px', height: '22px' }} />
          </div>
          <div className="ps-skeleton-block" style={{ width: '110px', height: '30px', borderRadius: '20px' }} />
        </div>
        <div className="library-shelf-split-layout">
          <div className="library-shelf-split-lead" style={{ cursor: 'default' }}>
            <div className="ps-skeleton-block" style={{ width: '100%', height: '190px', borderRadius: 'var(--radius-sm)' }} />
            <div className="library-split-lead-body" style={{ gap: '0.5rem' }}>
              <div className="ps-skeleton-block" style={{ width: '70px', height: '14px' }} />
              <div className="ps-skeleton-block" style={{ width: '92%', height: '20px' }} />
              <div className="ps-skeleton-block" style={{ width: '68%', height: '16px' }} />
            </div>
          </div>
          <div className="library-shelf-split-side">
            {[0, 1].map((idx) => (
              <div key={idx} className="library-shelf-side-card" style={{ cursor: 'default' }}>
                <div className="library-side-thumb">
                  <div className="ps-skeleton-block" style={{ width: '100%', height: '100%', borderRadius: '6px' }} />
                </div>
                <div className="library-side-content" style={{ gap: '0.4rem' }}>
                  <div className="ps-skeleton-block" style={{ width: '60px', height: '12px' }} />
                  <div className="ps-skeleton-block" style={{ width: '90%', height: '16px' }} />
                  <div className="ps-skeleton-block" style={{ width: '50%', height: '12px' }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (shelfArticles.length === 0) {
    return null;
  }

  const shelfName = translateCategoryName(cat.name, currentLanguage);
  const storyCount = shelfArticles.length;
  const leadStory = shelfArticles[0];
  const secondaryStories = shelfArticles.slice(1);

  return (
    <div className="newsroom-library-shelf">
      {/* Shelf Header */}
      <div className="library-shelf-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          <span className="library-shelf-accent-bar" aria-hidden="true" />
          <h3 className="library-shelf-title">
            {shelfName}
          </h3>
          <span className="library-shelf-count-chip">
            {storyCount} {storyCount === 1 ? t('singleStoryCount', currentLanguage) : t('storiesCount', currentLanguage)}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
          {storyCount > 2 && (
            <div className="library-shelf-nav-arrows">
              <button
                type="button"
                onClick={() => handleScrollRail('left')}
                className="library-shelf-nav-btn"
                title={t('scrollLeft', currentLanguage)}
                aria-label="Scroll left"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                type="button"
                onClick={() => handleScrollRail('right')}
                className="library-shelf-nav-btn"
                title={t('scrollRight', currentLanguage)}
                aria-label="Scroll right"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}

          <button
            onClick={() => onSelectCategory && onSelectCategory(cat.slug)}
            className="library-shelf-viewall-btn"
            aria-label={`View all stories in ${shelfName}`}
          >
            <span>{currentLanguage === 'hi' ? `${shelfName} ${t('allInShelf', currentLanguage)}` : `${t('allInShelf', currentLanguage)} ${shelfName}`}</span>
            <ArrowRight size={14} />
          </button>
        </div>
      </div>

      {/* Shelf Content Layout based on article density */}
      {storyCount === 1 ? (
        <div
          className="library-shelf-single-lead ps-card-reveal"
          style={{ '--stagger-index': 0 }}
          onClick={() => onSelectArticle && onSelectArticle(leadStory)}
        >
          <div className="library-single-thumb-wrap">
            {leadStory.featured_image ? (
              <img
                src={leadStory.featured_image}
                alt={leadStory.title}
                loading="lazy"
                onError={(e) => { e.currentTarget.style.display = 'none'; }}
              />
            ) : (
              <div className="library-thumb-placeholder">
                <Newspaper size={36} />
              </div>
            )}
            {leadStory.format === 'live' && (
              <span className="library-badge-live">
                <Radio size={10} /> {(leadStory.live_status || 'active') === 'active' ? 'LIVE' : 'CONCLUDED'}
              </span>
            )}
          </div>

          <div className="library-single-content">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <span className="story-category-tag">
                {shelfName}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                {leadStory.video_url && (
                  <span className="library-video-badge">
                    <Play size={10} fill="#fff" /> Video
                  </span>
                )}
                {onQuickAudioRead && (
                  <button
                    onClick={(e) => onQuickAudioRead(e, leadStory)}
                    className="btn btn-outline library-audio-btn"
                    title="Listen to story audio"
                  >
                    {playingArticleId === leadStory.id ? <Pause size={12} /> : <Volume2 size={12} />}
                    <span>{playingArticleId === leadStory.id ? t('playing', currentLanguage) : t('listen', currentLanguage)}</span>
                  </button>
                )}
              </div>
            </div>

            <h4 className="library-single-title">
              <ArticleLink article={leadStory} onSelect={onSelectArticle}>{leadStory.title}</ArticleLink>
            </h4>

            {leadStory.summary && (
              <p className="library-single-summary">
                {leadStory.summary}
              </p>
            )}

            <div className="story-meta library-card-meta">
              <span style={{ fontWeight: '600', color: 'var(--text-main)' }}>
                {leadStory.author?.name || 'PublicSpark Desk'}
              </span>
              <span>•</span>
              <span>{formatPublishedTime(leadStory.published_at, currentLanguage)}</span>
              <span>•</span>
              <span>
                <Clock size={11} style={{ display: 'inline', verticalAlign: 'middle', marginRight: '2px' }} />
                {leadStory.reading_time_mins || calculateReadingTime(leadStory.content || '', currentLanguage)?.minutes || 1} {t('minsRead', currentLanguage)}
              </span>
            </div>
          </div>
        </div>
      ) : storyCount >= 2 && storyCount <= 3 ? (
        <div className="library-shelf-split-layout">
          <div
            className="library-shelf-split-lead ps-card-reveal"
            style={{ '--stagger-index': 0 }}
            onClick={() => onSelectArticle && onSelectArticle(leadStory)}
          >
            <div className="library-split-thumb-wrap">
              {leadStory.featured_image ? (
                <img
                  src={leadStory.featured_image}
                  alt={leadStory.title}
                  loading="lazy"
                  onError={(e) => { e.currentTarget.style.display = 'none'; }}
                />
              ) : (
                <div className="library-thumb-placeholder">
                  <Newspaper size={32} />
                </div>
              )}
              {leadStory.format === 'live' && (
                <span className="library-badge-live">
                  <Radio size={10} /> {(leadStory.live_status || 'active') === 'active' ? 'LIVE' : 'CONCLUDED'}
                </span>
              )}
            </div>
            <div className="library-split-lead-body">
              <span className="story-category-tag">{shelfName}</span>
              <h4 className="library-split-lead-title">
                <ArticleLink article={leadStory} onSelect={onSelectArticle}>{leadStory.title}</ArticleLink>
              </h4>
              {leadStory.summary && (
                <p className="library-split-lead-summary">{leadStory.summary}</p>
              )}
              <div className="story-meta library-card-meta">
                <span>{leadStory.author?.name || 'PublicSpark Desk'}</span>
                <span>•</span>
                <span>{formatPublishedTime(leadStory.published_at, currentLanguage)}</span>
                <span>•</span>
                <span>
                  <Clock size={11} style={{ display: 'inline', verticalAlign: 'middle', marginRight: '2px' }} />
                  {leadStory.reading_time_mins || calculateReadingTime(leadStory.content || '', currentLanguage)?.minutes || 1} {t('minsRead', currentLanguage)}
                </span>
              </div>
            </div>
          </div>

          <div className="library-shelf-split-side">
            {secondaryStories.map((art, secIdx) => (
              <div
                key={art.id}
                className="library-shelf-side-card ps-card-reveal"
                style={{ '--stagger-index': secIdx + 1 }}
                onClick={() => onSelectArticle && onSelectArticle(art)}
              >
                <div className="library-side-thumb">
                  {art.featured_image ? (
                    <img
                      src={art.featured_image}
                      alt={art.title}
                      loading="lazy"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  ) : (
                    <div className="library-thumb-placeholder-sm">
                      <Newspaper size={18} />
                    </div>
                  )}
                </div>
                <div className="library-side-content">
                  <span className="story-category-tag">{shelfName}</span>
                  <h5 className="library-side-title">
                    <ArticleLink article={art} onSelect={onSelectArticle}>{art.title}</ArticleLink>
                  </h5>
                  <div className="story-meta" style={{ fontSize: '0.7rem' }}>
                    <span>{art.author?.name || 'PublicSpark Desk'}</span>
                    <span>•</span>
                    <span>{formatPublishedTime(art.published_at, currentLanguage)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div
          ref={railRef}
          className="library-shelf-scroll-rail"
          tabIndex={0}
          role="region"
          aria-label={`${shelfName} stories rail`}
        >
          {shelfArticles.map((art, cardIdx) => (
            <div
              key={art.id}
              className="story-card-secondary library-shelf-scroll-card ps-card-reveal"
              onClick={() => onSelectArticle && onSelectArticle(art)}
              style={{ '--stagger-index': Math.min(cardIdx, 6), cursor: 'pointer' }}
            >
              <div className="secondary-card-img-wrap">
                <div className="img-container">
                  {art.featured_image ? (
                    <img
                      src={art.featured_image}
                      alt={art.title}
                      loading="lazy"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                        const ph = e.currentTarget.parentElement?.querySelector('.library-thumb-placeholder');
                        if (ph) ph.style.display = 'flex';
                      }}
                    />
                  ) : null}
                  <div
                    className="library-thumb-placeholder"
                    style={{ display: art.featured_image ? 'none' : 'flex' }}
                  >
                    <Newspaper size={24} color="var(--text-subtle)" />
                  </div>
                </div>
              </div>
              <div className="secondary-card-content">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
                  <span className="story-category-tag">{shelfName}</span>
                  {art.video_url && (
                    <span className="library-video-badge">
                      <Play size={10} fill="#fff" /> Video
                    </span>
                  )}
                </div>
                <h4 className="story-card-title">
                  <ArticleLink article={art} onSelect={onSelectArticle}>{art.title}</ArticleLink>
                </h4>
                <div className="story-meta" style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginTop: 'auto' }}>
                  <span>{art.author?.name || 'Staff Reporter'}</span>
                  <span>•</span>
                  <span>{formatPublishedTime(art.published_at, currentLanguage)}</span>
                  <span>•</span>
                  <span>
                    <Clock size={11} style={{ display: 'inline', verticalAlign: 'middle' }} /> {art.reading_time_mins || calculateReadingTime(art.content || '', currentLanguage)?.minutes || 1} {t('minsRead', currentLanguage)}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * PublicSpark Newsroom Library — Independent Per-Section Streaming Shelves
 * Each category fetches and renders independently as soon as its own data arrives.
 */
export default function CategoryShelvesSection({
  categories = [],
  currentLanguage = 'hi',
  onSelectArticle,
  onSelectCategory,
  onQuickAudioRead,
  playingArticleId
}) {
  const [shelfCounts, setShelfCounts] = useState({});

  const handleStatusReport = useCallback((slug, count) => {
    setShelfCounts((prev) => (prev[slug] === count ? prev : { ...prev, [slug]: count }));
  }, []);

  if (!categories || categories.length === 0) {
    return null;
  }

  const activeCount = Object.values(shelfCounts).filter((c) => c > 0).length;
  const allResolved = categories.every((c) => typeof shelfCounts[c.slug] === 'number');
  if (allResolved && activeCount === 0) {
    return null;
  }

  return (
    <section
      className="newsroom-library-shelves-container"
      aria-label={currentLanguage === 'hi' ? 'समाचार लाइब्रेरी शेल्व्स' : 'Newsroom Category Shelves'}
    >
      {/* Section Global Super-Header */}
      <div className="library-shelves-master-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
          <div className="library-shelves-icon-badge">
            <BookOpen size={18} color="var(--accent-crimson)" />
          </div>
          <div>
            <h2 className="library-shelves-master-title">
              {t('newsroomLibraryTitle', currentLanguage)}
            </h2>
            <p className="library-shelves-master-subtitle">
              {t('newsroomLibrarySubtitle', currentLanguage)}
            </p>
          </div>
        </div>

        <div className="library-shelves-stats-pill">
          <span>{activeCount > 0 ? activeCount : categories.length} {t('activeShelves', currentLanguage)}</span>
        </div>
      </div>

      {categories.map((cat) => (
        <CategoryShelfItem
          key={cat.slug || cat.id}
          cat={cat}
          currentLanguage={currentLanguage}
          onSelectArticle={onSelectArticle}
          onSelectCategory={onSelectCategory}
          onQuickAudioRead={onQuickAudioRead}
          playingArticleId={playingArticleId}
          onStatusReport={handleStatusReport}
        />
      ))}
    </section>
  );
}


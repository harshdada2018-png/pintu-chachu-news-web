import React, { useState, useRef, useEffect } from 'react';
import { Bold, Heading2, Heading3, List, X } from 'lucide-react';

/**
 * Shared Article Body Editor with Desktop Right-Click & Mobile Selection Floating Format Menu.
 * Outputs standard Markdown (**bold**, ### H3, ## H2, - list) so TTS audio stripping
 * and 19-language translation remain 100% intact.
 */
export default function ArticleContentEditor({
  value = '',
  onChange,
  rows = 8,
  disabled = false,
  placeholder = '',
  required = false,
  style = {}
}) {
  const textareaRef = useRef(null);
  const menuRef = useRef(null);
  const [menu, setMenu] = useState({ open: false, x: 0, y: 0, start: 0, end: 0 });

  useEffect(() => {
    if (!menu.open) return;
    const handleOutside = (e) => {
      if (menuRef.current && menuRef.current.contains(e.target)) return;
      setMenu(prev => ({ ...prev, open: false }));
    };
    const handleEsc = (e) => {
      if (e.key === 'Escape') setMenu(prev => ({ ...prev, open: false }));
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [menu.open]);

  const emitChange = (nextVal, nextStart, nextEnd) => {
    if (onChange) {
      onChange({ target: { value: nextVal } });
    }
    setMenu(prev => ({ ...prev, open: false }));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        if (typeof nextStart === 'number' && typeof nextEnd === 'number') {
          el.setSelectionRange(nextStart, nextEnd);
        }
      }
    });
  };

  const handleContextMenu = (e) => {
    if (disabled) return;
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end <= start) return; // Allow native browser menu when nothing is selected

    e.preventDefault();
    const x = Math.min(window.innerWidth - 250, Math.max(12, e.clientX));
    const y = Math.min(window.innerHeight - 170, Math.max(12, e.clientY));
    setMenu({ open: true, x, y, start, end });
  };

  const handleTouchSelect = () => {
    if (disabled) return;
    const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
    if (!isTouch) return;
    setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (end <= start) {
        setMenu(prev => (prev.open ? { ...prev, open: false } : prev));
        return;
      }
      const rect = el.getBoundingClientRect();
      const x = Math.min(window.innerWidth - 250, Math.max(12, rect.left + 12));
      const y = Math.max(12, rect.top - 48);
      setMenu({ open: true, x, y, start, end });
    }, 90);
  };

  const applyBold = () => {
    const text = String(value || '');
    const { start, end } = menu;
    if (end <= start) return;

    const rawSel = text.slice(start, end);
    const leadSpace = (rawSel.match(/^\s*/) || [''])[0];
    const trailSpace = (rawSel.match(/\s*$/) || [''])[0];
    const core = rawSel.slice(leadSpace.length, rawSel.length - trailSpace.length);
    if (!core) return;

    // Toggle off if already bolded inside selection or immediately wrapped by **
    if (core.startsWith('**') && core.endsWith('**') && core.length > 4) {
      const unwrapped = core.slice(2, -2);
      const next = text.slice(0, start) + leadSpace + unwrapped + trailSpace + text.slice(end);
      emitChange(next, start + leadSpace.length, start + leadSpace.length + unwrapped.length);
      return;
    }
    if (text.slice(Math.max(0, start - 2), start) === '**' && text.slice(end, end + 2) === '**') {
      const next = text.slice(0, start - 2) + rawSel + text.slice(end + 2);
      emitChange(next, start - 2, end - 2);
      return;
    }

    const wrapped = `${leadSpace}**${core}**${trailSpace}`;
    const next = text.slice(0, start) + wrapped + text.slice(end);
    emitChange(next, start + leadSpace.length, start + leadSpace.length + core.length + 4);
  };

  const applyLinePrefix = (prefix) => {
    const text = String(value || '');
    const { start, end } = menu;
    const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
    const nextNewline = text.indexOf('\n', end);
    const lineEnd = nextNewline === -1 ? text.length : nextNewline;

    const block = text.slice(lineStart, lineEnd);
    const lines = block.split('\n');
    const updated = lines.map((ln) => {
      const trimmed = ln.trimStart();
      if (prefix === '- ') {
        return trimmed.startsWith('- ') ? trimmed.slice(2) : `- ${trimmed.replace(/^#{1,6}\s*/, '')}`;
      }
      const clean = trimmed.replace(/^#{1,6}\s*/, '');
      return trimmed.startsWith(prefix) ? clean : `${prefix}${clean}`;
    }).join('\n');

    const next = text.slice(0, lineStart) + updated + text.slice(lineEnd);
    emitChange(next, lineStart, lineStart + updated.length);
  };

  const btnStyle = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.3rem',
    padding: '0.38rem 0.58rem',
    fontSize: '0.76rem',
    fontWeight: '700',
    borderRadius: '4px',
    border: '1px solid var(--border-medium)',
    background: 'var(--bg-main)',
    color: 'var(--text-main)',
    cursor: 'pointer',
    whiteSpace: 'nowrap'
  };

  return (
    <div style={{ position: 'relative' }}>
      <textarea
        ref={textareaRef}
        rows={rows}
        value={value}
        disabled={disabled}
        onChange={onChange}
        onContextMenu={handleContextMenu}
        onTouchEnd={handleTouchSelect}
        onKeyDown={() => { if (menu.open) setMenu(prev => ({ ...prev, open: false })); }}
        placeholder={placeholder}
        required={required}
        style={style}
      />

      {menu.open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Text formatting options"
          style={{
            position: 'fixed',
            left: `${menu.x}px`,
            top: `${menu.y}px`,
            zIndex: 10000,
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-sm)',
            boxShadow: 'var(--shadow-lg)',
            padding: '0.35rem',
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0.3rem',
            alignItems: 'center',
            maxWidth: 'calc(100vw - 24px)'
          }}
        >
          <button type="button" onClick={applyBold} style={btnStyle} title="Bold / Unbold selected text">
            <Bold size={13} />
            <span>Bold</span>
          </button>
          <button type="button" onClick={() => applyLinePrefix('### ')} style={btnStyle} title="Medium Heading Size">
            <Heading3 size={13} />
            <span>Size +</span>
          </button>
          <button type="button" onClick={() => applyLinePrefix('## ')} style={btnStyle} title="Large Heading Size">
            <Heading2 size={13} />
            <span>Size ++</span>
          </button>
          <button type="button" onClick={() => applyLinePrefix('- ')} style={btnStyle} title="Bullet List">
            <List size={13} />
            <span>List</span>
          </button>
          <button
            type="button"
            onClick={() => setMenu(prev => ({ ...prev, open: false }))}
            style={{ ...btnStyle, padding: '0.35rem', border: 'none', background: 'transparent' }}
            aria-label="Close formatting menu"
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}


import React, { useState, useRef, useEffect } from 'react';
import { Bold, Heading2, Heading3, List, X } from 'lucide-react';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function inlineMdToHtml(text) {
  const escaped = escapeHtml(text);
  return escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function markdownToEditorHtml(md) {
  const raw = String(md || '');
  if (!raw) return '';
  const lines = raw.split('\n');
  const htmlParts = [];
  let inList = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('- ')) {
      if (!inList) {
        htmlParts.push('<ul>');
        inList = true;
      }
      htmlParts.push(`<li>${inlineMdToHtml(trimmed.slice(2))}</li>`);
      continue;
    }
    if (inList) {
      htmlParts.push('</ul>');
      inList = false;
    }
    if (!trimmed) {
      htmlParts.push('<div><br></div>');
    } else if (trimmed.startsWith('###')) {
      htmlParts.push(`<h3>${inlineMdToHtml(trimmed.replace(/^###\s*/, ''))}</h3>`);
    } else if (trimmed.startsWith('##')) {
      htmlParts.push(`<h2>${inlineMdToHtml(trimmed.replace(/^##\s*/, ''))}</h2>`);
    } else {
      htmlParts.push(`<div>${inlineMdToHtml(line)}</div>`);
    }
  }
  if (inList) htmlParts.push('</ul>');
  return htmlParts.join('');
}

function inlineNodesToMd(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  const tag = node.tagName;
  if (tag === 'BR') return '';
  let inner = '';
  for (const child of node.childNodes) {
    inner += inlineNodesToMd(child);
  }
  const isBoldTag = tag === 'STRONG' || tag === 'B' || (node.style && (node.style.fontWeight === 'bold' || Number(node.style.fontWeight) >= 600));
  if (isBoldTag && inner.trim()) {
    const lead = (inner.match(/^\s*/) || [''])[0];
    const trail = (inner.match(/\s*$/) || [''])[0];
    const core = inner.slice(lead.length, inner.length - trail.length);
    return core ? `${lead}**${core}**${trail}` : inner;
  }
  return inner;
}

function editorDomToMarkdown(root) {
  if (!root) return '';
  const lines = [];

  const walkBlock = (node) => {
    if (node.nodeType === 3) {
      const txt = (node.nodeValue || '').replace(/\u00a0/g, ' ');
      if (txt) lines.push(txt);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === 'UL' || tag === 'OL') {
      for (const li of node.children) {
        if (li.tagName === 'LI') {
          const itemText = inlineNodesToMd(li).replace(/\u00a0/g, ' ').trim();
          if (itemText) lines.push(`- ${itemText}`);
        }
      }
      return;
    }
    if (tag === 'H2') {
      const txt = inlineNodesToMd(node).replace(/\u00a0/g, ' ').trim();
      lines.push(txt ? `## ${txt}` : '');
      return;
    }
    if (tag === 'H3') {
      const txt = inlineNodesToMd(node).replace(/\u00a0/g, ' ').trim();
      lines.push(txt ? `### ${txt}` : '');
      return;
    }
    if (tag === 'DIV' || tag === 'P') {
      if (node.childNodes.length === 1 && node.firstChild?.tagName === 'BR') {
        lines.push('');
        return;
      }
      const hasChildBlocks = Array.from(node.children || []).some(c => ['DIV', 'P', 'H2', 'H3', 'UL', 'OL'].includes(c.tagName));
      if (hasChildBlocks) {
        for (const child of node.childNodes) walkBlock(child);
        return;
      }
      const txt = inlineNodesToMd(node).replace(/\u00a0/g, ' ');
      lines.push(txt);
      return;
    }
    const inlineTxt = inlineNodesToMd(node).replace(/\u00a0/g, ' ');
    if (inlineTxt) lines.push(inlineTxt);
  };

  for (const child of root.childNodes) {
    walkBlock(child);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Shared Visual WYSIWYG Article Body Editor.
 * Writers see actual bold/headings (zero ** or # clutter) while saving clean Markdown
 * behind the scenes for 19-language translation and TTS audio.
 */
export default function ArticleContentEditor({
  value = '',
  onChange,
  rows = 14,
  disabled = false,
  placeholder = '',
  style = {}
}) {
  const editorRef = useRef(null);
  const menuRef = useRef(null);
  const savedRangeRef = useRef(null);
  const lastEmittedMdRef = useRef(null);
  const [menu, setMenu] = useState({ open: false, x: 0, y: 0 });
  const [isEmpty, setIsEmpty] = useState(() => !String(value || '').trim());

  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const normalized = String(value || '');
    setIsEmpty(!normalized.trim());
    if (normalized !== lastEmittedMdRef.current) {
      el.innerHTML = markdownToEditorHtml(normalized);
      lastEmittedMdRef.current = normalized;
    }
  }, [value]);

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

  const syncMarkdownFromDom = () => {
    const el = editorRef.current;
    if (!el) return;
    const md = editorDomToMarkdown(el);
    lastEmittedMdRef.current = md;
    setIsEmpty(!md.trim());
    if (onChange) {
      onChange({ target: { value: md } });
    }
  };

  const captureSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
    }
  };

  const restoreSelection = () => {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (sel && savedRangeRef.current) {
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    }
  };

  const handleContextMenu = (e) => {
    if (disabled) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return;
    captureSelection();
    e.preventDefault();
    const x = Math.min(window.innerWidth - 260, Math.max(12, e.clientX));
    const y = Math.min(window.innerHeight - 170, Math.max(12, e.clientY));
    setMenu({ open: true, x, y });
  };

  const handleTouchSelect = () => {
    if (disabled) return;
    const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
    if (!isTouch) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setMenu(prev => (prev.open ? { ...prev, open: false } : prev));
        return;
      }
      captureSelection();
      const el = editorRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const x = Math.min(window.innerWidth - 260, Math.max(12, rect.left + 12));
      const y = Math.max(12, rect.top - 48);
      setMenu({ open: true, x, y });
    }, 90);
  };

  const execFormat = (command, val = null) => {
    restoreSelection();
    document.execCommand(command, false, val);
    syncMarkdownFromDom();
    setMenu(prev => ({ ...prev, open: false }));
  };

  const toggleHeading = (tag) => {
    restoreSelection();
    const sel = window.getSelection();
    const anchor = sel?.anchorNode;
    const block = anchor?.nodeType === 1 ? anchor.closest('h2, h3, div, p') : anchor?.parentElement?.closest('h2, h3, div, p');
    const currentTag = block?.tagName;
    document.execCommand('formatBlock', false, currentTag === tag.toUpperCase() ? 'DIV' : tag.toUpperCase());
    syncMarkdownFromDom();
    setMenu(prev => ({ ...prev, open: false }));
  };

  const handlePaste = (e) => {
    if (disabled) return;
    e.preventDefault();
    const plain = e.clipboardData?.getData('text/plain') || '';
    document.execCommand('insertText', false, plain);
    syncMarkdownFromDom();
  };

  const minPx = Math.max(240, Number(rows || 14) * 23);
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
      <style>{`
        .ps-visual-editor h2 { font-size: 1.38rem; font-weight: 800; margin: 0.65rem 0 0.35rem; line-height: 1.3; font-family: var(--font-serif); }
        .ps-visual-editor h3 { font-size: 1.18rem; font-weight: 800; margin: 0.55rem 0 0.3rem; line-height: 1.35; font-family: var(--font-serif); }
        .ps-visual-editor strong, .ps-visual-editor b { font-weight: 800; }
        .ps-visual-editor ul { margin: 0.4rem 0 0.4rem 1.35rem; padding: 0; }
        .ps-visual-editor li { margin-bottom: 0.25rem; }
      `}</style>

      {isEmpty && placeholder && (
        <div
          style={{
            position: 'absolute',
            top: style.padding || '0.75rem',
            left: style.padding || '0.75rem',
            right: '1rem',
            color: 'var(--text-subtle)',
            fontSize: style.fontSize || '0.92rem',
            pointerEvents: 'none',
            opacity: 0.75
          }}
        >
          {placeholder}
        </div>
      )}

      <div
        ref={editorRef}
        className="ps-visual-editor"
        contentEditable={!disabled}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        onInput={syncMarkdownFromDom}
        onPaste={handlePaste}
        onContextMenu={handleContextMenu}
        onTouchEnd={handleTouchSelect}
        onKeyDown={() => { if (menu.open) setMenu(prev => ({ ...prev, open: false })); }}
        style={{
          boxSizing: 'border-box',
          minHeight: `${minPx}px`,
          maxHeight: '560px',
          overflowY: 'auto',
          resize: 'vertical',
          outline: 'none',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          ...style,
          fontFamily: 'inherit',
          opacity: disabled ? 0.65 : 1
        }}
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
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => execFormat('bold')} style={btnStyle} title="Bold / Unbold selected text">
            <Bold size={13} />
            <span>Bold</span>
          </button>
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => toggleHeading('h3')} style={btnStyle} title="Medium Heading Size">
            <Heading3 size={13} />
            <span>Size +</span>
          </button>
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => toggleHeading('h2')} style={btnStyle} title="Large Heading Size">
            <Heading2 size={13} />
            <span>Size ++</span>
          </button>
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => execFormat('insertUnorderedList')} style={btnStyle} title="Bullet List">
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

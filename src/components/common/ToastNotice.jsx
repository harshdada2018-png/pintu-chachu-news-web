import React, { useEffect } from 'react';
import { Languages, X } from 'lucide-react';

export default function ToastNotice({ message, isOpen, onClose, duration = 4000 }) {
  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => {
      onClose();
    }, duration);
    return () => clearTimeout(timer);
  }, [isOpen, duration, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        bottom: '1.25rem',
        right: '1.25rem',
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        gap: '0.75rem',
        padding: '0.75rem 1rem',
        background: '#0F172A',
        color: '#FFFFFF',
        borderRadius: '12px',
        boxShadow: '0 14px 34px rgba(0, 0, 0, 0.28)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        maxWidth: 'min(420px, calc(100vw - 2.5rem))',
        width: 'auto'
      }}
    >
      <div
        style={{
          padding: '0.45rem',
          borderRadius: '8px',
          background: 'rgba(99, 102, 241, 0.22)',
          color: '#A5B4FC',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0
        }}
      >
        <Languages size={18} />
      </div>
      <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: '600', lineHeight: '1.35', flex: 1, color: '#F8FAFC', wordBreak: 'break-word' }}>
        {message}
      </p>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close notification"
        style={{
          width: '32px',
          height: '32px',
          borderRadius: '8px',
          border: 'none',
          background: 'rgba(255, 255, 255, 0.08)',
          color: '#CBD5E1',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
          flexShrink: 0
        }}
      >
        <X size={16} />
      </button>
    </div>
  );
}

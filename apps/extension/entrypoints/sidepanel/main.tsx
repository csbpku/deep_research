import React from 'react';
import { createRoot } from 'react-dom/client';
import '../../src/sidepanel/styles/tokens.css';
import { initializeLocale } from '../../src/lib/i18n.js';
import { resolveColorScheme } from '../../src/lib/color-scheme.js';
import { ReaderProvider } from '../../src/sidepanel/state/ReaderContext.tsx';
import { App } from '../../src/sidepanel/App.tsx';

if (typeof document !== 'undefined') {
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.readerScheme = resolveColorScheme('system', prefersDark);
}

void initializeLocale()
  .catch(() => {})
  .then(() => {
    const container = document.getElementById('root');
    if (!container) return;
    createRoot(container).render(
      <ReaderProvider>
        <App />
      </ReaderProvider>,
    );
    document.documentElement.dataset.readerReady = 'true';
  });

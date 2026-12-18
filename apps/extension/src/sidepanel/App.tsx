import React from 'react';
import { t } from '../lib/i18n.js';
import { useReader } from './state/ReaderContext.tsx';
import { TopChrome } from './components/TopChrome.tsx';
import { OnboardingView } from './components/OnboardingView.tsx';
import { ContextRibbon } from './components/ContextRibbon.tsx';
import { ChatStream } from './components/ChatStream.tsx';
import { Composer } from './components/Composer.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import { SettingsView } from './components/SettingsView.tsx';

function StudyWorkspace() {
  return (
    <section
      id="tab-study"
      data-testid="study-view"
      className="r-study-view"
      aria-label={t('研读工作台')}
    >
      <ContextRibbon />
      <ChatStream />
      <Composer />
    </section>
  );
}

export function App() {
  const { hydrated, scheme, onboardingOpen, activeTab, toast, dismissToast } = useReader();
  const toastNode = toast ? (
    <div
      className="r-toast"
      data-tone={toast.tone}
      role="status"
      aria-live="polite"
    >
      <span className="r-toast-text">{toast.message}</span>
      <button
        type="button"
        className="r-icon-btn"
        style={{ width: 24, height: 24, borderColor: 'transparent', flexShrink: 0 }}
        aria-label={t('收起提示')}
        onClick={dismissToast}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  ) : null;

  return (
    <main className="r-shell" data-reader-scheme={scheme} data-reader-hydrated={hydrated ? 'true' : 'false'}>
      {onboardingOpen ? (
        <>
          {toastNode}
          <OnboardingView />
        </>
      ) : (
        <div className="r-workspace-body" data-testid="workspace-shell">
          <TopChrome />
          {toastNode}
          {activeTab === 'study' && <StudyWorkspace />}
          {activeTab === 'library' && <LibraryView />}
          {activeTab === 'settings' && <SettingsView />}
        </div>
      )}
    </main>
  );
}

export default App;

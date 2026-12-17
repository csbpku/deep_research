import React from 'react';
import { t } from '../../i18n.js';
import { useReader } from './state/ReaderContext.tsx';
import { TopChrome } from './components/TopChrome.tsx';
import { OnboardingView } from './components/OnboardingView.tsx';

function StudyPlaceholder() {
  const { pageContext, activationNeeded, activateCurrentPage, openDemoArticle } = useReader();

  return (
    <section
      id="tab-study"
      data-testid="study-view"
      className="r-placeholder-view r-scroll"
      aria-label={t('研读工作台')}
    >
      <div className="r-card" style={{ marginTop: 0 }}>
        <div className="r-card-head">
          <span className="r-card-title">
            {pageContext?.title || t('打开一个网页后开始阅读')}
          </span>
        </div>
        <p className="r-card-desc">
          {pageContext?.url
            ? pageContext.url
            : activationNeeded?.reason === 'unsupported'
              ? t('当前页面不支持阅读，请切换到公开文章、文档或 GitHub 页面。')
              : t('点击上方“翻译”或“总结”，或在文章中划词提问。')}
        </p>
        {!pageContext?.url && (
          <div className="r-row" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="r-btn r-btn-primary"
              onClick={() => void activateCurrentPage()}
            >
              {activationNeeded?.reason === 'permission' ? t('启用此站点') : t('读取当前页面')}
            </button>
            <button
              type="button"
              className="r-btn r-btn-ghost"
              onClick={() => void openDemoArticle()}
            >
              {t('打开示例文章')}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function LibraryPlaceholder() {
  const { notes, sessions } = useReader();
  return (
    <section
      id="tab-library"
      data-testid="library-view"
      className="r-placeholder-view r-scroll"
      aria-label={t('知识库')}
    >
      <div className="r-card" style={{ marginTop: 0 }}>
        <div className="r-card-head">
          <span className="r-card-title">{t('知识库')}</span>
          <span className="r-muted-text r-tnum">
            {t('{0} 条摘录 · {1} 段会话', notes.length, sessions.length)}
          </span>
        </div>
        <p className="r-card-desc">
          {t('收藏的摘录、AI 结论和历史阅读会话会保存在这里。')}
        </p>
      </div>
    </section>
  );
}

function SettingsPlaceholder() {
  const { provider, capabilities, account, reopenOnboarding } = useReader();
  return (
    <section
      id="tab-settings"
      data-testid="settings-view"
      className="r-placeholder-view r-scroll"
      aria-label={t('设置')}
    >
      <div className="r-card" style={{ marginTop: 0 }}>
        <div className="r-card-head">
          <span className="r-card-title">{t('模型与偏好设置')}</span>
        </div>
        <p className="r-card-desc">
          {provider?.model
            ? t('当前模型：{0}', provider.model)
            : t('尚未配置本地或云端阅读模型。')}
        </p>
        <div className="r-row" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="r-btn r-btn-secondary"
            onClick={() => void reopenOnboarding()}
          >
            {t('重新打开引导')}
          </button>
        </div>
      </div>

      {capabilities.canConnectPlatform && (
        <div className="r-card" style={{ marginTop: 0 }}>
          <div className="r-card-head">
            <span className="r-card-title">{t('外部知识库连接器')}</span>
            <span className="r-muted-text">
              {account.connected ? t('已连接') : t('未连接')}
            </span>
          </div>
          <p className="r-card-desc">{account.origin}</p>
        </div>
      )}
    </section>
  );
}

export function App() {
  const { scheme, onboardingOpen, activeTab, toast, dismissToast } = useReader();

  return (
    <main className="r-shell" data-reader-scheme={scheme}>
      {onboardingOpen ? (
        <OnboardingView />
      ) : (
        <div className="r-workspace-body" data-testid="workspace-shell">
          <TopChrome />
          {activeTab === 'study' && <StudyPlaceholder />}
          {activeTab === 'library' && <LibraryPlaceholder />}
          {activeTab === 'settings' && <SettingsPlaceholder />}
        </div>
      )}

      {toast && (
        <div
          className="r-toast"
          data-tone={toast.tone}
          role="status"
          aria-live="polite"
        >
          <span>{toast.message}</span>
          <button
            type="button"
            className="r-icon-btn"
            style={{ width: 24, height: 24, borderColor: 'transparent' }}
            aria-label={t('收起提示')}
            onClick={dismissToast}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}
    </main>
  );
}

export default App;

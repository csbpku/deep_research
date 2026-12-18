import React, { useState } from 'react';
import { findProvider } from '../../lib/provider-catalog.js';
import { t } from '../../lib/i18n.js';
import { useReader, type LocalModelFinding } from '../state/ReaderContext.tsx';

type QuickProviderId = 'deepseek' | 'openai' | 'anthropic' | 'custom';

const QUICK_PROVIDERS: ReadonlyArray<{
  id: QuickProviderId;
  label: string;
  defaultModel: string;
}> = [
  { id: 'deepseek', label: 'DeepSeek', defaultModel: 'deepseek-chat' },
  { id: 'openai', label: 'OpenAI', defaultModel: 'gpt-4o-mini' },
  { id: 'anthropic', label: 'Claude', defaultModel: 'claude-sonnet-4-5' },
  { id: 'custom', label: '自定义', defaultModel: '' },
];

export function OnboardingView() {
  const {
    capabilities,
    localModelFindings,
    localModelDetection,
    localModelError,
    detectLocalServices,
    saveProviderConfig,
    openDemoArticle,
    dismissOnboarding,
    setActiveTab,
    showToast,
  } = useReader();

  const [selectedProvider, setSelectedProvider] = useState<QuickProviderId>('deepseek');
  const [apiKey, setApiKey] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const handleUseLocal = async (finding: LocalModelFinding) => {
    setSaving(true);
    setFormError('');
    try {
      await saveProviderConfig({
        providerKind: finding.providerKind,
        baseUrl: finding.baseUrl,
        model: finding.model,
        apiKey: '',
      });
      showToast(t('已连接 {0}：{1}。打开文章后即可翻译和提问。', finding.label, finding.model), 'success');
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t('连接本机模型失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveApiKey = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    const trimmedKey = apiKey.trim();
    const presetMeta = QUICK_PROVIDERS.find((item) => item.id === selectedProvider)!;
    const catalogEntry = findProvider(selectedProvider);
    const baseUrl = selectedProvider === 'custom' ? customBaseUrl.trim() : (catalogEntry?.baseUrl ?? '');
    const model =
      selectedProvider === 'custom' ? customModel.trim() : presetMeta.defaultModel;

    if (!trimmedKey) {
      setFormError(t('请先输入 API Key'));
      return;
    }
    if (!baseUrl) {
      setFormError(t('请输入完整的 API 地址，例如 https://example.com/v1'));
      return;
    }
    if (!model) {
      setFormError(t('请填写模型名称'));
      return;
    }

    setSaving(true);
    try {
      await saveProviderConfig({
        providerKind: selectedProvider,
        baseUrl,
        apiKey: trimmedKey,
        model,
      });
      showToast(t('模型配置已保存，打开文章即可开始研读。'), 'success');
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t('保存模型配置失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleOpenConnectorSettings = async () => {
    await dismissOnboarding();
    setActiveTab('settings');
  };

  const scanning = localModelDetection === 'loading';

  return (
    <section
      id="view-onboarding"
      data-testid="onboarding-view"
      className="r-onboarding r-scroll"
      aria-label={t('首次配置引导')}
    >
      <div>
        <div className="r-onboarding-head">
          <div className="r-brand">
            <span className="r-brand-mark" aria-hidden="true">
              R
            </span>
            <span className="r-brand-name">Reader</span>
          </div>
          <button
            id="onboarding-demo-btn"
            type="button"
            data-testid="onboarding-demo-btn"
            className="r-link-btn"
            onClick={() => void openDemoArticle()}
          >
            {t('先用内置示例体验 60 秒')}
          </button>
        </div>

        <h1 className="r-heading">{t('开始研读当前网页')}</h1>
        <p className="r-lead">
          {t('正文仅在你发起翻译或提问时发送。无需注册账号即可在本地完成精读与笔记沉淀。')}
        </p>

        <div className="r-card">
          <div className="r-card-head">
            <span className="r-card-title">{t('本机模型')}</span>
            <span className="r-badge-success">{t('免 API Key')}</span>
          </div>
          <p className="r-card-desc">
            {t('自动连接本地运行的 Ollama、LM Studio 或兼容代理。')}
          </p>
          <div className="r-row" style={{ marginTop: 12 }}>
            <button
              id="detect-local-btn"
              type="button"
              data-testid="detect-local-btn"
              className="r-btn r-btn-secondary"
              disabled={scanning || saving}
              onClick={() => void detectLocalServices()}
            >
              {scanning
                ? t('正在检测本机服务…')
                : localModelFindings?.length
                  ? t('重新检测本机模型')
                  : t('检测本机模型')}
            </button>
          </div>

          {localModelDetection === 'ready' && localModelFindings && localModelFindings.length > 0 && (
            <div data-testid="local-models-list">
              {localModelFindings.map((finding) => (
                <div key={finding.id} className="r-local-found">
                  <div className="r-local-found-meta">
                    <div className="r-local-found-title r-mono">
                      {finding.label} · {finding.model}
                    </div>
                    <div className="r-local-found-sub">
                      {finding.baseUrl} · {t('{0} 个模型', finding.count)}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid={`use-local-${finding.id}`}
                    className="r-btn r-btn-primary r-btn-sm"
                    disabled={saving}
                    onClick={() => void handleUseLocal(finding)}
                  >
                    {t('立即使用')}
                  </button>
                </div>
              ))}
            </div>
          )}

          {localModelDetection === 'empty' && (
            <p className="r-muted-text" style={{ marginTop: 10 }}>
              {t('没有检测到本机模型服务。先启动 Ollama 或 LM Studio，或在下方用 API Key 配置云端服务。')}
            </p>
          )}

          {localModelDetection === 'error' && localModelError && (
            <p className="r-error-text">{localModelError}</p>
          )}
        </div>

        <form className="r-card" onSubmit={(e) => void handleSaveApiKey(e)}>
          <div className="r-card-head">
            <span className="r-card-title">{t('自有 API Key')}</span>
            <span className="r-muted-text">{t('OpenAI / Anthropic 兼容')}</span>
          </div>

          <div className="r-pill-group" role="group" aria-label={t('常用模型服务商')}>
            {QUICK_PROVIDERS.map((item) => (
              <button
                key={item.id}
                type="button"
                data-onb-provider={item.id}
                className="r-pill-choice"
                aria-pressed={selectedProvider === item.id}
                onClick={() => {
                  setSelectedProvider(item.id);
                  setFormError('');
                }}
              >
                {t(item.label)}
              </button>
            ))}
          </div>

          {selectedProvider === 'custom' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
              <input
                type="url"
                data-testid="onb-custom-url"
                className="r-input"
                value={customBaseUrl}
                onChange={(e) => setCustomBaseUrl(e.target.value)}
                placeholder={t('API 地址，例如 https://api.example.com/v1')}
                aria-label={t('自定义 API 地址')}
              />
              <input
                type="text"
                data-testid="onb-custom-model"
                className="r-input"
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
                placeholder={t('模型 ID，例如 gpt-4o-mini')}
                aria-label={t('模型名称')}
              />
            </div>
          )}

          <div className="r-row" style={{ marginTop: 10 }}>
            <input
              id="onb-api-key"
              data-testid="onb-api-key"
              type="password"
              className="r-input"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={t('输入 API Key')}
              aria-label="API Key"
            />
            <button
              id="onb-start-btn"
              type="submit"
              data-testid="onb-start-btn"
              className="r-btn r-btn-primary"
              disabled={saving}
            >
              {t('开始使用')}
            </button>
          </div>

          {formError && <p className="r-error-text">{formError}</p>}
        </form>
      </div>

      <footer className="r-onboarding-footer">
        <span>{t('数据默认保存在本地浏览器')}</span>
        {capabilities.canConnectPlatform && (
          <button
            id="onb-connector-link"
            type="button"
            data-testid="onboarding-connector-link"
            className="r-link-btn r-link-btn-muted"
            onClick={() => void handleOpenConnectorSettings()}
          >
            {t('已有外部知识库连接器？去设置配置')}
          </button>
        )}
      </footer>
    </section>
  );
}

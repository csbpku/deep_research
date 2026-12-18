import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { PROVIDER_CATALOG, PROVIDER_GROUPS, findProvider } from '../../lib/provider-catalog.js';
import { TRANSLATION_LANGUAGES } from '../../lib/translation-language.js';
import { siteRuleFor } from '../../lib/site-rules.js';
import { formatTokens } from '../../lib/cost-estimate.js';
import {
  useReader,
  type LocalModelFinding,
  type ReaderColorSchemePreference,
  type ReaderTypeScale,
  type SiteRuleMode,
} from '../state/ReaderContext.tsx';

function formatOriginHost(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function SettingsView() {
  const {
    capabilities,
    account,
    provider,
    schemePreference,
    setSchemePreference,
    typeScale,
    setTypeScale,
    targetLanguage,
    setTargetLanguage,
    translationLayout,
    setTranslationLayout,
    siteRules,
    updateSiteRule,
    pageContext,
    glossaryText,
    saveGlossaryText,
    monthUsage,
    translationModel,
    pricing,
    saveUsageConfig,
    syncPrefs,
    updateSyncPrefs,
    localModelFindings,
    localModelDetection,
    localModelError,
    detectLocalServices,
    discoverProviderModels,
    testProviderConnection,
    saveProviderConfig,
    connectPlatform,
    disconnectPlatform,
    exportAllData,
    importAllData,
    clearTranslationCache,
    clearLocalData,
    localResetCounter,
    setActiveTab,
    showToast,
  } = useReader();

  const initialKind = provider?.providerKind || 'openai';
  const [providerKind, setProviderKind] = useState<string>(initialKind);
  const [baseUrl, setBaseUrl] = useState<string>(
    () => provider?.baseUrl || findProvider(initialKind)?.baseUrl || '',
  );
  const [apiKey, setApiKey] = useState<string>(() => provider?.apiKey || '');
  const [model, setModel] = useState<string>(() => provider?.model || '');
  const [showKey, setShowKey] = useState(false);

  const [discoveredModels, setDiscoveredModels] = useState<Array<{ id: string; label: string }>>([]);
  const [discovering, setDiscovering] = useState(false);
  const [testing, setTesting] = useState(false);
  const [savingProvider, setSavingProvider] = useState(false);
  const [providerStatus, setProviderStatus] = useState<{
    tone: 'idle' | 'success' | 'error';
    text: string;
  }>({ tone: 'idle', text: '' });

  const [glossaryDraft, setGlossaryDraft] = useState<string>(glossaryText);
  const [translationModelDraft, setTranslationModelDraft] = useState<string>(translationModel);
  const [inputPriceDraft, setInputPriceDraft] = useState<string>(
    pricing.inputPerMillion ? String(pricing.inputPerMillion) : '',
  );
  const [outputPriceDraft, setOutputPriceDraft] = useState<string>(
    pricing.outputPerMillion ? String(pricing.outputPerMillion) : '',
  );

  const [platformOriginInput, setPlatformOriginInput] = useState<string>(account.origin || '');
  const [confirmClearData, setConfirmClearData] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const discoverSeqRef = useRef(0);
  const discoverAbortRef = useRef<AbortController | null>(null);

  const cancelModelDiscovery = () => {
    discoverSeqRef.current += 1;
    discoverAbortRef.current?.abort();
    discoverAbortRef.current = null;
    setDiscovering(false);
  };

  useEffect(() => () => {
    discoverSeqRef.current += 1;
    discoverAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    cancelModelDiscovery();
    if (!provider) {
      setProviderKind('openai');
      setBaseUrl(findProvider('openai')?.baseUrl || '');
      setApiKey('');
      setModel('');
      setDiscoveredModels([]);
      setProviderStatus({ tone: 'idle', text: '' });
      return;
    }
    setProviderKind(provider.providerKind || 'openai');
    setBaseUrl(provider.baseUrl || findProvider(provider.providerKind || 'openai')?.baseUrl || '');
    setApiKey(provider.apiKey || '');
    setModel(provider.model || '');
  }, [provider, localResetCounter]);

  useEffect(() => {
    setGlossaryDraft(glossaryText);
  }, [glossaryText]);

  useEffect(() => {
    setTranslationModelDraft(translationModel);
    setInputPriceDraft(pricing.inputPerMillion ? String(pricing.inputPerMillion) : '');
    setOutputPriceDraft(pricing.outputPerMillion ? String(pricing.outputPerMillion) : '');
  }, [translationModel, pricing.inputPerMillion, pricing.outputPerMillion]);

  useEffect(() => {
    if (account.origin) {
      setPlatformOriginInput(account.origin);
    }
  }, [account.origin]);

  const currentSiteResolution = useMemo(
    () => siteRuleFor(pageContext?.url || '', siteRules),
    [pageContext?.url, siteRules],
  );

  const handleProviderChange = (nextKind: string) => {
    cancelModelDiscovery();
    setProviderKind(nextKind);
    const catalogItem = findProvider(nextKind);
    setBaseUrl(catalogItem?.baseUrl || '');
    setDiscoveredModels([]);
    setProviderStatus({ tone: 'idle', text: '' });
  };

  const handleDiscoverModels = async () => {
    if (discovering) return;
    const seq = ++discoverSeqRef.current;
    discoverAbortRef.current?.abort();
    const controller = new AbortController();
    discoverAbortRef.current = controller;
    setDiscovering(true);
    setProviderStatus({ tone: 'idle', text: t('正在读取模型列表…') });
    try {
      const list = await discoverProviderModels(
        { providerKind, baseUrl, apiKey, model },
        { signal: controller.signal },
      );
      if (discoverSeqRef.current !== seq) return;
      setDiscoveredModels(list);
      if (!model && list[0]?.id) {
        setModel(list[0].id);
      }
      setProviderStatus({
        tone: 'success',
        text: t('已读取 {0} 个模型。', list.length),
      });
    } catch (error) {
      if (discoverSeqRef.current !== seq) return;
      setProviderStatus({
        tone: 'error',
        text: error instanceof Error ? error.message : t('读取模型列表失败'),
      });
    } finally {
      if (discoverSeqRef.current === seq) {
        setDiscovering(false);
        discoverAbortRef.current = null;
      }
    }
  };

  const handleTestConnection = async () => {
    if (testing) return;
    setTesting(true);
    setProviderStatus({ tone: 'idle', text: t('正在测试所选模型…') });
    try {
      const res = await testProviderConnection({ providerKind, baseUrl, apiKey, model });
      setProviderStatus({
        tone: 'success',
        text: t('连接成功 · {0} · {1} 秒', res.model, (res.latencyMs / 1000).toFixed(1)),
      });
    } catch (error) {
      setProviderStatus({
        tone: 'error',
        text: error instanceof Error ? error.message : t('连接测试失败'),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveProvider = async (event: React.FormEvent) => {
    event.preventDefault();
    if (savingProvider) return;
    setSavingProvider(true);
    setProviderStatus({ tone: 'idle', text: '' });
    try {
      const saved = await saveProviderConfig({
        providerKind,
        baseUrl,
        apiKey,
        model: model.trim(),
      });
      setProviderStatus({ tone: 'success', text: t('模型配置已保存。') });
      showToast(t('模型配置已保存：{0}', saved.model || saved.providerKind), 'success');
    } catch (error) {
      setProviderStatus({
        tone: 'error',
        text: error instanceof Error ? error.message : t('保存模型配置失败'),
      });
    } finally {
      setSavingProvider(false);
    }
  };

  const handleApplyLocalFinding = (finding: LocalModelFinding) => {
    setProviderKind(finding.providerKind);
    setBaseUrl(finding.baseUrl);
    setApiKey('');
    setModel(finding.model);
    setDiscoveredModels(finding.models.map((id) => ({ id, label: id })));
    setProviderStatus({
      tone: 'success',
      text: t('已填入本机服务 {0}，点击“保存配置”即可启用。', finding.label),
    });
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await importAllData(JSON.parse(text));
    } catch (error) {
      showToast(
        error instanceof SyntaxError
          ? t('导入文件不是有效的 JSON，请选择导出的阅读数据文件。')
          : error instanceof Error
            ? error.message
            : t('导入失败'),
        'error',
      );
    } finally {
      event.target.value = '';
    }
  };

  const renderConnectorCard = () => {
    if (!capabilities.canConnectPlatform) return null;

    if (account.connected) {
      return (
        <section
          className="r-card r-connector-card"
          data-testid="settings-connector-card"
          data-connected="true"
          aria-label={t('Deep Research 连接器')}
        >
          <div className="r-card-head">
            <span className="r-card-title">{t('Deep Research 连接器')}</span>
            <span className="r-badge-success">{t('已连接')}</span>
          </div>
          <p className="r-card-desc">
            {account.user?.email || account.user?.name || t('已授权账号')}
            {account.origin ? ` · ${formatOriginHost(account.origin)}` : ''}
          </p>

          <div className="r-sync-toggles">
            <label className="r-check-row">
              <input
                type="checkbox"
                data-testid="sync-pref-radar"
                checked={syncPrefs.radarBrief}
                onChange={(e) => void updateSyncPrefs({ radarBrief: e.target.checked })}
              />
              <span>{t('自动带入雷达简报与专题关联')}</span>
            </label>
            <label className="r-check-row">
              <input
                type="checkbox"
                data-testid="sync-pref-session"
                checked={syncPrefs.crossDeviceSession}
                onChange={(e) => void updateSyncPrefs({ crossDeviceSession: e.target.checked })}
              />
              <span>{t('跨设备自动续接阅读会话')}</span>
            </label>
            <label className="r-check-row">
              <input
                type="checkbox"
                data-testid="sync-pref-knowledge"
                checked={syncPrefs.remoteKnowledgeSync}
                onChange={(e) => void updateSyncPrefs({ remoteKnowledgeSync: e.target.checked })}
              />
              <span>{t('知识卡与研究库双向同步')}</span>
            </label>
          </div>

          <div className="r-row" style={{ marginTop: 12 }}>
            <button
              type="button"
              data-testid="settings-disconnect-btn"
              className="r-btn r-btn-secondary"
              onClick={() => void disconnectPlatform()}
            >
              {t('断开连接（切回独立模式）')}
            </button>
          </div>
        </section>
      );
    }

    return (
      <section
        className="r-card r-connector-card"
        data-testid="settings-connector-card"
        data-connected="false"
        aria-label={t('Deep Research 连接器')}
      >
        <div className="r-card-head">
          <span className="r-card-title">{t('Deep Research 连接器')}</span>
          <span className="r-muted-text">{t('可选')}</span>
        </div>
        <p className="r-card-desc">
          {t('连接后可带入技术雷达简报、跨设备续接阅读会话，并将知识卡双向同步至研究库。')}
        </p>
        <div className="r-settings-field" style={{ marginTop: 10 }}>
          <label className="r-field-label" htmlFor="settings-platform-origin">
            {t('平台地址')}
          </label>
          <input
            id="settings-platform-origin"
            type="url"
            data-testid="settings-platform-origin"
            className="r-input"
            value={platformOriginInput}
            onChange={(e) => setPlatformOriginInput(e.target.value)}
            placeholder="https://research.example.com"
          />
        </div>
        <div className="r-row" style={{ marginTop: 10 }}>
          <button
            type="button"
            data-testid="settings-connect-btn"
            className="r-btn r-btn-secondary"
            onClick={() => void connectPlatform(platformOriginInput)}
          >
            {t('连接 Deep Research 平台')}
          </button>
        </div>
      </section>
    );
  };

  return (
    <section
      id="tab-settings"
      data-testid="settings-view"
      className="r-settings-view"
      aria-label={t('设置')}
    >
      <div className="r-settings-header">
        <button
          type="button"
          data-testid="settings-back-btn"
          className="r-link-btn r-settings-back-btn"
          onClick={() => setActiveTab('study')}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
          <span>{t('返回研读')}</span>
        </button>
        <h2 className="r-settings-heading">{t('设置')}</h2>
      </div>

      <div className="r-settings-body r-scroll">
        {capabilities.canConnectPlatform && account.connected && renderConnectorCard()}

        <form
          className="r-card"
          data-testid="settings-model-card"
          onSubmit={(e) => void handleSaveProvider(e)}
        >
          <div className="r-card-head">
            <span className="r-card-title">{t('本地 / 自有模型服务')}</span>
            {provider?.model && <span className="r-muted-text r-mono">{provider.model}</span>}
          </div>
          <p className="r-card-desc">
            {t('支持本机 Ollama / LM Studio 或自有 API Key，正文仅在翻译或提问时发送。')}
          </p>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-provider-select">
              {t('服务商')}
            </label>
            <select
              id="settings-provider-select"
              data-testid="settings-provider-select"
              className="r-select r-select-full"
              value={providerKind}
              onChange={(e) => handleProviderChange(e.target.value)}
            >
              {PROVIDER_GROUPS.map((group) => (
                <optgroup key={group.id} label={t(group.label)}>
                  {PROVIDER_CATALOG.filter((item) => item.group === group.id).map((item) => (
                    <option key={item.id} value={item.id}>
                      {t(item.label)}
                      {item.subtitle ? ` (${t(item.subtitle)})` : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-provider-url">
              {t('API 地址')}
            </label>
            <input
              id="settings-provider-url"
              type="url"
              data-testid="settings-provider-url"
              className="r-input"
              value={baseUrl}
              onChange={(e) => {
                cancelModelDiscovery();
                setDiscoveredModels([]);
                setBaseUrl(e.target.value);
              }}
              placeholder="https://api.example.com/v1"
            />
          </div>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-provider-key">
              API Key
            </label>
            <div className="r-row">
              <input
                id="settings-provider-key"
                type={showKey ? 'text' : 'password'}
                data-testid="settings-provider-key"
                className="r-input"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={t('输入服务商提供的 Key（本地服务可留空）')}
              />
              <button
                type="button"
                data-testid="settings-key-toggle"
                className="r-icon-btn"
                aria-pressed={showKey}
                aria-label={showKey ? t('隐藏 API Key') : t('显示 API Key')}
                title={showKey ? t('隐藏 API Key') : t('显示 API Key')}
                onClick={() => setShowKey((prev) => !prev)}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  aria-hidden="true"
                >
                  {showKey ? (
                    <>
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                      <path d="m1 1 22 22" />
                    </>
                  ) : (
                    <>
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </>
                  )}
                </svg>
              </button>
            </div>
          </div>

          <div className="r-settings-field">
            <div className="r-field-head">
              <label className="r-field-label" htmlFor="settings-model-input">
                {t('模型 ID')}
              </label>
              <button
                type="button"
                data-testid="settings-discover-models-btn"
                className="r-link-btn"
                disabled={discovering}
                onClick={() => void handleDiscoverModels()}
              >
                {discovering ? t('正在读取…') : t('读取模型列表')}
              </button>
            </div>

            {discoveredModels.length > 0 && (
              <select
                data-testid="settings-model-select"
                className="r-select r-select-full"
                style={{ marginBottom: 6 }}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                aria-label={t('选择模型')}
              >
                <option value="">{t('请选择模型')}</option>
                {discoveredModels.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            )}

            <input
              id="settings-model-input"
              type="text"
              data-testid="settings-model-input"
              className="r-input"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={t('填写精确的模型 ID，例如 deepseek-chat')}
            />
          </div>

          <div className="r-settings-actions-wrap">
            <button
              type="button"
              data-testid="settings-save-provider-btn"
              className="r-btn r-btn-primary"
              disabled={savingProvider}
              onClick={(e) => void handleSaveProvider(e)}
            >
              {savingProvider ? t('保存中…') : t('保存配置')}
            </button>
            <button
              type="button"
              data-testid="settings-test-connection-btn"
              className="r-btn r-btn-secondary"
              disabled={testing}
              onClick={() => void handleTestConnection()}
            >
              {testing ? t('测试中…') : t('测试连接')}
            </button>
            <button
              type="button"
              data-testid="settings-scan-local-btn"
              className="r-btn r-btn-ghost"
              disabled={localModelDetection === 'loading'}
              onClick={() => void detectLocalServices()}
            >
              {localModelDetection === 'loading' ? t('扫描中…') : t('扫描本机模型')}
            </button>
          </div>

          {providerStatus.text && (
            <p
              className={
                providerStatus.tone === 'error'
                  ? 'r-error-text'
                  : providerStatus.tone === 'success'
                    ? 'r-success-text'
                    : 'r-muted-text'
              }
              style={{ marginTop: 8 }}
            >
              {providerStatus.text}
            </p>
          )}

          {localModelDetection === 'ready' && localModelFindings && localModelFindings.length > 0 && (
            <div className="r-settings-local-list" data-testid="settings-local-findings">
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
                    className="r-btn r-btn-secondary r-btn-sm"
                    onClick={() => handleApplyLocalFinding(finding)}
                  >
                    {t('填入')}
                  </button>
                </div>
              ))}
            </div>
          )}

          {localModelDetection === 'empty' && (
            <p className="r-muted-text" style={{ marginTop: 8 }}>
              {t('没有检测到运行中的本机模型服务。')}
            </p>
          )}
          {localModelDetection === 'error' && localModelError && (
            <p className="r-error-text">{localModelError}</p>
          )}
        </form>

        <section className="r-card" data-testid="settings-prefs-card" aria-label={t('阅读与翻译偏好')}>
          <div className="r-card-head">
            <span className="r-card-title">{t('阅读与翻译偏好')}</span>
          </div>

          <div className="r-settings-field">
            <span className="r-field-label">{t('翻译展示方式')}</span>
            <div className="r-pill-group" role="group" aria-label={t('翻译展示方式')}>
              <button
                type="button"
                data-testid="settings-layout-stacked"
                className="r-pill-choice"
                aria-pressed={translationLayout === 'stacked'}
                onClick={() => void setTranslationLayout('stacked')}
              >
                {t('双语对照')}
              </button>
              <button
                type="button"
                data-testid="settings-layout-replace"
                className="r-pill-choice"
                aria-pressed={translationLayout === 'replace'}
                onClick={() => void setTranslationLayout('replace')}
              >
                {t('替换原文')}
              </button>
            </div>
          </div>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-target-lang">
              {t('默认目标语言')}
            </label>
            <select
              id="settings-target-lang"
              data-testid="settings-target-lang"
              className="r-select r-select-full"
              value={targetLanguage}
              onChange={(e) => void setTargetLanguage(e.target.value)}
            >
              <option value="interface">{t('跟随界面')}</option>
              {TRANSLATION_LANGUAGES.map((lang) => (
                <option key={lang.value} value={lang.value}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>

          <div className="r-settings-field">
            <span className="r-field-label">{t('字号与阅读密度')}</span>
            <div className="r-pill-group" role="group" aria-label={t('字号与阅读密度')}>
              {(
                [
                  { id: 'compact', label: '紧凑' },
                  { id: 'comfortable', label: '舒适' },
                  { id: 'large', label: '大字' },
                ] as ReadonlyArray<{ id: ReaderTypeScale; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`settings-scale-${opt.id}`}
                  className="r-pill-choice"
                  aria-pressed={typeScale === opt.id}
                  onClick={() => void setTypeScale(opt.id)}
                >
                  {t(opt.label)}
                </button>
              ))}
            </div>
          </div>

          <div className="r-settings-field">
            <span className="r-field-label">{t('主题外观')}</span>
            <div className="r-pill-group" role="group" aria-label={t('主题外观')}>
              {(
                [
                  { id: 'system', label: '跟随系统' },
                  { id: 'light', label: '浅色' },
                  { id: 'dark', label: '深色' },
                ] as ReadonlyArray<{ id: ReaderColorSchemePreference; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`settings-scheme-${opt.id}`}
                  className="r-pill-choice"
                  aria-pressed={schemePreference === opt.id}
                  onClick={() => void setSchemePreference(opt.id)}
                >
                  {t(opt.label)}
                </button>
              ))}
            </div>
          </div>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-site-rule">
              {t('当前站点自动翻译规则')}
            </label>
            <select
              id="settings-site-rule"
              data-testid="settings-site-rule"
              className="r-select r-select-full"
              disabled={!currentSiteResolution.host}
              value={currentSiteResolution.mode}
              onChange={(e) => {
                if (currentSiteResolution.host) {
                  void updateSiteRule(currentSiteResolution.host, e.target.value as SiteRuleMode);
                }
              }}
            >
              <option value="ask">{t('每次询问')}</option>
              <option value="always">{t('总是自动翻译')}</option>
              <option value="never">{t('从不自动翻译')}</option>
            </select>
            <p className="r-muted-text" style={{ margin: '4px 0 0' }}>
              {currentSiteResolution.host
                ? t('当前站点：{0}', currentSiteResolution.host)
                : t('打开公开网页后可针对当前站点设置自动翻译规则。')}
            </p>
          </div>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-glossary-input">
              {t('翻译术语表')}
            </label>
            <textarea
              id="settings-glossary-input"
              data-testid="settings-glossary-input"
              className="r-inline-note-textarea"
              rows={3}
              value={glossaryDraft}
              onChange={(e) => setGlossaryDraft(e.target.value)}
              placeholder={t('每行一条，例如：Backpressure => 背压')}
            />
            <div className="r-row" style={{ marginTop: 6, justifyContent: 'space-between' }}>
              <span className="r-muted-text">{t('格式：原词 => 译法')}</span>
              <button
                type="button"
                data-testid="settings-glossary-save"
                className="r-btn r-btn-secondary r-btn-sm"
                onClick={() => void saveGlossaryText(glossaryDraft)}
              >
                {t('保存术语表')}
              </button>
            </div>
          </div>
        </section>

        <section className="r-card" data-testid="settings-data-card" aria-label={t('用量统计与本地数据')}>
          <div className="r-card-head">
            <span className="r-card-title">{t('用量统计与本地数据')}</span>
          </div>
          <p className="r-card-desc" data-testid="settings-usage-summary">
            {monthUsage.translation.requests === 0 && monthUsage.answer.requests === 0
              ? t('本月还没有调用模型。')
              : t(
                  '本月：翻译 {0} 次请求 / {1} 字符；问答 {2} 次。',
                  monthUsage.translation.requests,
                  formatTokens(monthUsage.translation.chars),
                  monthUsage.answer.requests,
                )}
          </p>

          <div className="r-settings-field">
            <label className="r-field-label" htmlFor="settings-translation-model">
              {t('翻译专用模型（可选）')}
            </label>
            <input
              id="settings-translation-model"
              type="text"
              className="r-input"
              value={translationModelDraft}
              onChange={(e) => setTranslationModelDraft(e.target.value)}
              placeholder={t('留空则复用主阅读模型')}
            />
          </div>

          <div className="r-settings-price-row">
            <div className="r-settings-field" style={{ flex: 1 }}>
              <label className="r-field-label" htmlFor="settings-price-input">
                {t('输入单价 (/1M)')}
              </label>
              <input
                id="settings-price-input"
                type="number"
                min="0"
                step="0.01"
                className="r-input"
                value={inputPriceDraft}
                onChange={(e) => setInputPriceDraft(e.target.value)}
                placeholder="0"
              />
            </div>
            <div className="r-settings-field" style={{ flex: 1 }}>
              <label className="r-field-label" htmlFor="settings-price-output">
                {t('输出单价 (/1M)')}
              </label>
              <input
                id="settings-price-output"
                type="number"
                min="0"
                step="0.01"
                className="r-input"
                value={outputPriceDraft}
                onChange={(e) => setOutputPriceDraft(e.target.value)}
                placeholder="0"
              />
            </div>
          </div>

          <div className="r-row" style={{ marginTop: 8 }}>
            <button
              type="button"
              data-testid="settings-save-usage-btn"
              className="r-btn r-btn-secondary r-btn-sm"
              onClick={() =>
                void saveUsageConfig({
                  translationModel: translationModelDraft,
                  inputPerMillion: Number(inputPriceDraft) || 0,
                  outputPerMillion: Number(outputPriceDraft) || 0,
                })
              }
            >
              {t('保存用量设置')}
            </button>
          </div>

          <div className="r-settings-data-actions">
            <button
              type="button"
              data-testid="settings-export-data-btn"
              className="r-btn r-btn-secondary r-btn-sm"
              onClick={() => void exportAllData()}
            >
              {t('导出阅读数据')}
            </button>
            <button
              type="button"
              data-testid="settings-import-data-btn"
              className="r-btn r-btn-secondary r-btn-sm"
              onClick={() => importInputRef.current?.click()}
            >
              {t('导入数据')}
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={(e) => void handleImportFile(e)}
            />
            <button
              type="button"
              data-testid="settings-clear-cache-btn"
              className="r-btn r-btn-ghost r-btn-sm"
              onClick={() => void clearTranslationCache()}
            >
              {t('清除翻译缓存')}
            </button>
            {confirmClearData ? (
              <div className="r-row">
                <button
                  type="button"
                  data-testid="settings-confirm-clear-data-btn"
                  className="r-btn r-btn-danger r-btn-sm"
                  onClick={() => {
                    setConfirmClearData(false);
                    void clearLocalData();
                  }}
                >
                  {t('确认清除')}
                </button>
                <button
                  type="button"
                  className="r-btn r-btn-ghost r-btn-sm"
                  onClick={() => setConfirmClearData(false)}
                >
                  {t('取消')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="settings-clear-data-btn"
                className="r-btn r-btn-ghost r-btn-sm"
                onClick={() => setConfirmClearData(true)}
              >
                {t('清除本地数据')}
              </button>
            )}
          </div>
          <p className="r-muted-text" style={{ margin: '8px 0 0' }}>
            {t('导出文件中不包含任何 API Key 或平台凭据。')}
          </p>
        </section>

        {capabilities.canConnectPlatform && !account.connected && renderConnectorCard()}
      </div>
    </section>
  );
}

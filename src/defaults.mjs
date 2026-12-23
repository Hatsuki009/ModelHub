// modelhub/src/defaults.mjs —— 默认网关配置、供应商骨架与预置逻辑别名

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3738;

export const DEFAULT_SETTINGS = {
  schema: 1,
  onboardingDone: false,
  adminAuth: {
    enabled: false,
    passwordHash: '',
    sessionTtlHours: 168, // 默认记住登录 7 天
  },
  privacyMask: {
    enabled: false,
    maskApiKeys: true,
    maskPrivateKeys: true,
    maskCredentials: true,
    maskEmails: false,
    maskPhones: false,
  },
  requireLocalToken: false,
  localTokens: [],
  defaultTimeoutMs: 90000,
  probeTimeoutMs: 12000,
  enableFailover: true,
  failoverStatuses: [408, 429, 500, 502, 503, 504],
  includeUsageOnStream: true,
  exposeProviderModels: true,
  corsOrigins: [
    'http://127.0.0.1:3737',
    'http://localhost:3737',
    'http://127.0.0.1:3738',
    'http://localhost:3738',
  ],
};

/** 预置供应商骨架（云端模板不含密钥且默认未启用，填入 Key 后启用即可；本机 Ollama 默认就绪）。 */
export const DEFAULT_PROVIDERS = [
  {
    id: 'deepseek-official',
    name: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    enabled: false,
    protocol: 'openai-compat',
    includeUsageOnStream: true,
    timeoutMs: 90000,
    extraHeaders: {},
    models: ['deepseek-chat', 'deepseek-reasoner'],
    note: '官方 OpenAI 兼容接口，支持 deepseek-chat / deepseek-reasoner',
  },
  {
    id: 'glm-compat',
    name: 'GLM 智谱（OpenAI 兼容）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: '',
    enabled: false,
    protocol: 'openai-compat',
    includeUsageOnStream: true,
    timeoutMs: 90000,
    extraHeaders: {},
    models: ['glm-4-flash', 'glm-4-plus', 'glm-4.5'],
    note: '智谱官方或中转 OpenAI 兼容端点',
  },
  {
    id: 'gemini-compat',
    name: 'Gemini（OpenAI 兼容端点）',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: '',
    enabled: false,
    protocol: 'openai-compat',
    includeUsageOnStream: true,
    timeoutMs: 90000,
    extraHeaders: {},
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    note: 'Gemini 官方 OpenAI 兼容端点或兼容中转',
  },
  {
    id: 'ollama-local',
    name: '本机 Ollama（无需 Key）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'ollama',
    enabled: true,
    protocol: 'openai-compat',
    includeUsageOnStream: true,
    timeoutMs: 120000,
    extraHeaders: {},
    models: ['qwen2.5:7b'],
    note: '本机 Ollama OpenAI 兼容服务，默认无需真实密钥',
  },
];

/** 预置逻辑别名与主备链骨架（顶部为主，后续按序容灾切换）。 */
export const DEFAULT_ALIASES = [
  {
    id: 'chat-fast',
    name: '日常快聊',
    description: '日常问答、快速响应，主用 DeepSeek，不可用时回退本机 Ollama',
    enabled: true,
    targets: [
      { providerId: 'deepseek-official', model: 'deepseek-chat', enabled: true },
      { providerId: 'ollama-local', model: 'qwen2.5:7b', enabled: true },
    ],
  },
  {
    id: 'chat-pro',
    name: '高质量推理',
    description: '复杂分析、长上下文与代码架构，主用 DeepSeek 推理，备选 Gemini Pro',
    enabled: true,
    targets: [
      { providerId: 'deepseek-official', model: 'deepseek-reasoner', enabled: true },
      { providerId: 'gemini-compat', model: 'gemini-2.5-pro', enabled: true },
      { providerId: 'deepseek-official', model: 'deepseek-chat', enabled: true },
    ],
  },
  {
    id: 'extract-cheap',
    name: '低成本抽取',
    description: '适合 MemoryCore 自动记忆抽取、批量分类与摘要任务',
    enabled: true,
    targets: [
      { providerId: 'glm-compat', model: 'glm-4-flash', enabled: true },
      { providerId: 'deepseek-official', model: 'deepseek-chat', enabled: true },
      { providerId: 'ollama-local', model: 'qwen2.5:7b', enabled: true },
    ],
  },
];

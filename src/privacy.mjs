// modelhub/src/privacy.mjs —— 本地 Prompt 敏感信息脱敏与回复自动还原引擎（零依赖、仅驻内存）
//
// 灵感来源：请求发往上游模型前，在本地自动识别并替换 API Key、私钥、凭据、邮箱、手机号等敏感信息为
// 语义一致的占位符（如 __MH_KEY_1__）；收到上游回复（含 SSE 流式分片）后，在本地无缝还原为原文。
// 所有映射表仅存在于单次请求的内存上下文中，绝不落盘、绝不写入账本。

export const DEFAULT_PRIVACY_MASK = {
  enabled: false,
  maskApiKeys: true,
  maskPrivateKeys: true,
  maskCredentials: true,
  maskEmails: false,
  maskPhones: false,
};

export function normalizePrivacyMaskConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: Boolean(src.enabled),
    maskApiKeys: src.maskApiKeys !== false,
    maskPrivateKeys: src.maskPrivateKeys !== false,
    maskCredentials: src.maskCredentials !== false,
    maskEmails: Boolean(src.maskEmails),
    maskPhones: Boolean(src.maskPhones),
  };
}

const PLACEHOLDER_PREFIX = '__MH_';

// 高置信度敏感模式集合（按优先级从长/特异到短/通用匹配，避免局部重叠误切）
const PATTERNS = [
  {
    category: 'privateKeys',
    tag: 'PRIVKEY',
    // PEM 格式私钥块（RSA / EC / OPENSSH / PRIVATE KEY）
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    category: 'apiKeys',
    tag: 'KEY',
    // 常见云与 AI API 密钥前缀：OpenAI/DeepSeek/Anthropic/GitHub/Google/AWS/Slack/Stripe/HuggingFace
    regex: /\b(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-proj-[a-zA-Z0-9_-]{16,}|sk-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{24,}|gho_[a-zA-Z0-9]{24,}|ghu_[a-zA-Z0-9]{24,}|ghs_[a-zA-Z0-9]{24,}|github_pat_[a-zA-Z0-9_]{24,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,}|hf_[a-zA-Z0-9]{24,}|rk_(?:live|test)_[0-9a-zA-Z]{16,}|pk_(?:live|test)_[0-9a-zA-Z]{16,})\b/g,
  },
  {
    category: 'credentials',
    tag: 'CRED',
    // URL 中的认证片段：scheme://user:password@host（只替换 password 部分，保留协议与主机便于模型理解）
    regex: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]{1,64}:)([^/\s@]{4,128})(@)/gi,
    groupIndex: 2,
  },
  {
    category: 'credentials',
    tag: 'CRED',
    // 常见环境变量或配置文件中的显式密钥赋值：API_KEY="xxx" / password: xxx / secret=xxx
    regex: /(\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|auth[_-]?token|db[_-]?password|password|passwd|private[_-]?token)\b\s*[:=]\s*['"]?)([A-Za-z0-9_./+=-]{8,128})(['"]?)/gi,
    groupIndex: 2,
  },
  {
    category: 'emails',
    tag: 'EMAIL',
    regex: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,16}\b/g,
  },
  {
    category: 'phones',
    tag: 'PHONE',
    // 中国大陆 11 位手机号（避免匹配长数字串的中间子串）
    regex: /(?<![0-9])1[3-9]\d{9}(?![0-9])/g,
  },
];

function isPlaceholderLike(val) {
  const s = String(val ?? '');
  if (!s) return true;
  if (s.startsWith(PLACEHOLDER_PREFIX) && s.endsWith('__')) return true;
  // 常见示例占位值不误脱敏
  if (/^(?:your[_-]?|example|placeholder|changeme|xxxxxxxx|sk-xxx|\*+)$/i.test(s)) return true;
  return false;
}

/**
 * 为单次请求创建隐私脱敏/还原上下文。
 */
export function createPrivacyContext(rawConfig, headerOverride = '') {
  const cfg = normalizePrivacyMaskConfig(rawConfig);
  const ov = String(headerOverride ?? '').trim().toLowerCase();
  if (ov === '1' || ov === 'true' || ov === 'on') cfg.enabled = true;
  if (ov === '0' || ov === 'false' || ov === 'off') cfg.enabled = false;

  const valueToPlaceholder = new Map();
  const placeholderToValue = new Map();
  let seq = 0;
  let maxPlaceholderLen = 0;
  let totalReplacements = 0;

  const activeRules = cfg.enabled
    ? PATTERNS.filter((p) => {
        if (p.category === 'privateKeys') return cfg.maskPrivateKeys;
        if (p.category === 'apiKeys') return cfg.maskApiKeys;
        if (p.category === 'credentials') return cfg.maskCredentials;
        if (p.category === 'emails') return cfg.maskEmails;
        if (p.category === 'phones') return cfg.maskPhones;
        return false;
      })
    : [];

  function registerSecret(secret, tag) {
    if (!secret || isPlaceholderLike(secret)) return secret;
    let ph = valueToPlaceholder.get(secret);
    if (!ph) {
      seq += 1;
      ph = `${PLACEHOLDER_PREFIX}${tag}_${seq}__`;
      valueToPlaceholder.set(secret, ph);
      placeholderToValue.set(ph, secret);
      if (ph.length > maxPlaceholderLen) maxPlaceholderLen = ph.length;
    }
    totalReplacements += 1;
    return ph;
  }

  function maskText(text) {
    if (!cfg.enabled || typeof text !== 'string' || !text || activeRules.length === 0) {
      return text;
    }
    let out = text;
    for (const rule of activeRules) {
      rule.regex.lastIndex = 0;
      if (rule.groupIndex === 2) {
        out = out.replace(rule.regex, (full, p1, p2, p3) => {
          if (isPlaceholderLike(p2)) return full;
          return `${p1}${registerSecret(p2, rule.tag)}${p3}`;
        });
      } else {
        out = out.replace(rule.regex, (match) => registerSecret(match, rule.tag));
      }
    }
    return out;
  }

  function unmaskText(text) {
    if (placeholderToValue.size === 0 || typeof text !== 'string' || !text) {
      return text;
    }
    if (!text.includes(PLACEHOLDER_PREFIX)) return text;
    return text.replace(/__MH_[A-Z]+_\d+__/g, (token) => (
      placeholderToValue.has(token) ? placeholderToValue.get(token) : token
    ));
  }

  /**
   * 对 OpenAI /Chat/Completions 请求体进行深拷贝脱敏（仅处理文本类字段，不动 model/参数/图片 base64）。
   */
  function maskOpenAiBody(body) {
    if (!cfg.enabled || !body || typeof body !== 'object') return body;
    const next = { ...body };
    if (Array.isArray(body.messages)) {
      next.messages = body.messages.map((m) => {
        if (!m || typeof m !== 'object') return m;
        const nm = { ...m };
        if (typeof m.content === 'string') {
          nm.content = maskText(m.content);
        } else if (Array.isArray(m.content)) {
          nm.content = m.content.map((part) => {
            if (part && typeof part === 'object' && typeof part.text === 'string') {
              return { ...part, text: maskText(part.text) };
            }
            return part;
          });
        }
        if (Array.isArray(m.tool_calls)) {
          nm.tool_calls = m.tool_calls.map((tc) => {
            if (tc?.function && typeof tc.function.arguments === 'string') {
              return {
                ...tc,
                function: {
                  ...tc.function,
                  arguments: maskText(tc.function.arguments),
                },
              };
            }
            return tc;
          });
        }
        return nm;
      });
    }
    if (typeof body.input === 'string') {
      next.input = maskText(body.input);
    } else if (Array.isArray(body.input)) {
      next.input = body.input.map((x) => (typeof x === 'string' ? maskText(x) : x));
    }
    return next;
  }

  /**
   * 还原非流式 OpenAI 响应体中的占位符。
   */
  function unmaskOpenAiResponse(obj) {
    if (placeholderToValue.size === 0 || !obj || typeof obj !== 'object') return obj;
    if (!Array.isArray(obj.choices)) return obj;
    return {
      ...obj,
      choices: obj.choices.map((c) => {
        if (!c || typeof c !== 'object' || !c.message) return c;
        const msg = { ...c.message };
        if (typeof msg.content === 'string') msg.content = unmaskText(msg.content);
        if (typeof msg.reasoning_content === 'string') msg.reasoning_content = unmaskText(msg.reasoning_content);
        if (Array.isArray(msg.tool_calls)) {
          msg.tool_calls = msg.tool_calls.map((tc) => {
            if (tc?.function && typeof tc.function.arguments === 'string') {
              return {
                ...tc,
                function: {
                  ...tc.function,
                  arguments: unmaskText(tc.function.arguments),
                },
              };
            }
            return tc;
          });
        }
        return { ...c, message: msg };
      }),
    };
  }

  /**
   * 创建用于流式 SSE 文本的零延迟还原器：
   * - 仅当文本尾部可能是不完整的 `__MH_...` 占位符前缀时才缓冲极短尾串；
   * - 其余文本立即还原并吐出，避免打字机卡顿。
   */
  function createStreamUnmasker() {
    let pending = '';
    const maxHold = Math.max(maxPlaceholderLen, 24);

    function findSafeSplitIndex(str) {
      // 从左往右检查尾部窗口，找到最早的可能是未闭合 __MH_ 占位符的起点（避免 "__" 被拆分）
      const minStart = Math.max(0, str.length - maxHold);
      for (let i = minStart; i < str.length; i += 1) {
        if (str[i] !== '_') continue;
        const tail = str.slice(i);
        // 若 tail 是 "__MH_" 的前缀（如 "_" / "__" / "__M" / "__MH" / "__MH_"），或以 "__MH_" 开头且未闭合
        if (PLACEHOLDER_PREFIX.startsWith(tail) || /^__MH_[A-Z0-9_]*$/.test(tail)) {
          return i;
        }
      }
      return str.length;
    }

    return {
      push(chunkText) {
        if (placeholderToValue.size === 0 || !chunkText) return chunkText || '';
        const combined = pending + chunkText;
        // 先替换已经完整的占位符
        const replaced = unmaskText(combined);
        const splitAt = findSafeSplitIndex(replaced);
        pending = replaced.slice(splitAt);
        return replaced.slice(0, splitAt);
      },
      flush() {
        if (!pending) return '';
        const out = unmaskText(pending);
        pending = '';
        return out;
      },
    };
  }

  return {
    enabled: cfg.enabled,
    config: cfg,
    get secretCount() {
      return placeholderToValue.size;
    },
    get replacementCount() {
      return totalReplacements;
    },
    maskText,
    unmaskText,
    maskOpenAiBody,
    unmaskOpenAiResponse,
    createStreamUnmasker,
    summary() {
      return {
        enabled: cfg.enabled,
        uniqueSecrets: placeholderToValue.size,
        replacements: totalReplacements,
      };
    },
  };
}

/**
 * 前端设置页的本地预览工具：对样本文本执行脱敏与还原预览（不留存数据）。
 */
export function previewPrivacyMask(sampleText, rawConfig) {
  const ctx = createPrivacyContext({ ...normalizePrivacyMaskConfig(rawConfig), enabled: true });
  const masked = ctx.maskText(String(sampleText ?? ''));
  const restored = ctx.unmaskText(masked);
  return {
    masked,
    restored,
    uniqueSecrets: ctx.secretCount,
    replacements: ctx.replacementCount,
    roundTripOk: restored === String(sampleText ?? ''),
  };
}

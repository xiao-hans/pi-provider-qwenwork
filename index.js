/**
 * pi-provider-qwenwork — 让 Pi 编码代理把「千问办公（QwenWorkCN）」当作模型 Provider。
 *
 * 原理（与 DSH 插件 dsh-qwen-connect 同源，复用其零依赖推理链）：
 *   1. lib/credentials.js 从 %APPDATA%\QwenWorkCN 用 DPAPI+AES-256-GCM 解出
 *      桌面 App 的登录态（auth-v2.dat），无需任何 API Key；
 *   2. lib/signer-session.js 用官方 App 同源的 WASM（research/wasm.bin）对
 *      上游推理请求签名（Cosy-* 头）；
 *   3. lib/chat-shim.js 在 127.0.0.1 随机端口起一个 OpenAI 兼容环回端点，
 *      把 /v1/chat/completions 翻译成上游 agent_chat_generation SSE；
 *   4. 本扩展把该环回端点注册进 Pi（registerProvider），Pi 的
 *      openai-completions 通道直接消费它。
 *
 * 企业 VPC 租户：端点由凭据 JWT 的 iss 自动派生（lib/endpoint.js），
 * 与 DSH 插件行为一致，无需配置。
 *
 * 前置条件：Windows + 已登录的千问办公桌面 App（QwenWorkCN）。
 */
import { startChatShim } from './lib/chat-shim.js';
import { getValidCredential } from './lib/credentials-seam.js';
import { QWENWORK_PROVIDER, FALLBACK_QWENWORK_MODELS, toPiModel } from './lib/models.js';
import { CONTINUE_PROMPT, MAX_AUTO_CONTINUES, looksLikeAbandonedStep } from './lib/stall-guard.js';

// 多会话/并发加载：每个 pi 实例拥有自己的 shim，注销只影响自己的那一个。
// 旧版这里用单个全局 shim，第二个会话加载会关掉第一个会话正在使用的端口。
const SHIM_REGISTRY_KEY = '__piProviderQwenworkShims__';
const LEGACY_RUNTIME_KEY = '__piProviderQwenworkShim__';

function shimRegistry() {
  let reg = globalThis[SHIM_REGISTRY_KEY];
  if (reg) return reg;
  reg = {
    byOwner: new WeakMap(),
    pending: new WeakMap(),
    live: new Set(),
    legacyWarned: false,
  };
  globalThis[SHIM_REGISTRY_KEY] = reg;

  // 旧版全局 shim 可能由尚未重新加载的会话持有；只提示，不替它关闭，
  // 否则又会回到"一个会话替另一个会话做主"的老问题。
  if (globalThis[LEGACY_RUNTIME_KEY] !== undefined && !reg.legacyWarned) {
    reg.legacyWarned = true;
    console.warn('[pi-provider-qwenwork] 检测到旧版全局 shim；本次加载将使用独立 shim，旧实例请随其会话退出。');
  }
  return reg;
}

function release(reg, record) {
  if (!record || record.closed) return;
  record.closed = true;
  reg.live.delete(record);
  const owner = record.ownerRef.deref();
  if (owner !== undefined && reg.byOwner.get(owner) === record) reg.byOwner.delete(owner);
}

function reapOrphans(reg) {
  for (const record of [...reg.live]) {
    if (record.closed) {
      reg.live.delete(record);
      continue;
    }
    if (record.ownerRef.deref() === undefined) {
      release(reg, record);
      record.shim.close().catch(() => {});
    }
  }
}

async function loadShimFor(pi, reg) {
  const previous = reg.byOwner.get(pi);
  if (previous) {
    release(reg, previous);
    await previous.shim.close().catch(() => {});
  }
  reapOrphans(reg);

  let shim;
  try {
    shim = await startChatShim({
      // 与 DSH 相同：走凭据接缝，token 过期自动刷新并回写轮换结果。
      getCredential: async () => getValidCredential(),
    });
  } catch (error) {
    console.error(
      '[pi-provider-qwenwork] 本地推理端点启动失败：',
      error?.message ?? error,
    );
    return;
  }

  const record = { shim, ownerRef: new WeakRef(pi), closed: false };
  reg.byOwner.set(pi, record);
  reg.live.add(record);

  try {
    pi.registerProvider(QWENWORK_PROVIDER, {
      name: 'QwenWork 千问办公',
      // ⚠️ shim.baseUrl 已含 /v1/chat/completions 路径；shim 的路由用
      // startsWith 放行（openai SDK 会在其后追加 /chat/completions），
      // 这是 DSH 侧实测可工作的形状，勿"顺手修正"成 origin。
      baseUrl: shim.baseUrl,
      // 环回共享密钥作为 API Key 回传（Authorization: Bearer <secret>），
      // shim 用常量时间比较校验；密钥只在进程内存在，不落盘。
      apiKey: shim.sharedSecret,
      api: 'openai-completions',
      // displayId:true —— pi 的选择器/状态栏只渲染描述符 id，故换用目录声明的
      // 人类可读全名（qwen3.8-flash）；请求回 shim 后由 normalizeModelKey()
      // 归一化回上游短 key。DSH 插件侧不传此项，行为不变。
      models: FALLBACK_QWENWORK_MODELS.map((m) => toPiModel(m, shim.baseUrl, { displayId: true })),
    });

    // 模型宣告下一步后直接 stop（见 lib/stall-guard.js）：收工前补一条可见的续跑提示。
    // 硬性护栏（对齐 dsh-qwen-connect）：非 completed 收尾后锁定 autoContinueDisarmed，
    // 直到下一条真实用户输入才解锁；若已有待处理用户输入或信号已中止，则直接让位。
    let autoContinues = 0;
    let autoContinueDisarmed = false;
    pi.on('input', () => {
      autoContinues = 0;
      autoContinueDisarmed = false;
      return { action: 'continue' };
    });
    pi.on('agent_before_settle', (event) => {
      if (event?.outcome && event.outcome !== 'completed') {
        autoContinueDisarmed = true;
        return undefined;
      }
      if (event?.signal?.aborted || event?.hasPendingInput === true) return undefined;
      if (autoContinueDisarmed || event?.continue || autoContinues >= MAX_AUTO_CONTINUES) return undefined;
      const last = event?.context?.llmMessages?.at(-1);
      if (last?.interrupted === true) {
        autoContinueDisarmed = true;
        return undefined;
      }
      if (!endedWithAbandonedStep(event.context.llmMessages)) return undefined;
      autoContinues += 1;
      return {
        entries: [
          ...event.entries,
          { type: 'custom_message', customType: 'qwenwork-auto-continue', content: CONTINUE_PROMPT, display: true },
        ],
        continue: true,
      };
    });

    pi.on('session_shutdown', async () => {
      release(reg, record);
      await shim.close().catch(() => {});
    });
  } catch (error) {
    release(reg, record);
    await shim.close().catch(() => {});
    throw error;
  }
}

export default async function (pi) {
  const reg = shimRegistry();
  const prior = reg.pending.get(pi) ?? Promise.resolve();
  const run = prior.catch(() => {}).then(() => loadShimFor(pi, reg));
  reg.pending.set(pi, run.catch(() => {}));
  return run;
}

function endedWithAbandonedStep(messages) {
  const last = messages.at(-1);
  if (last?.role !== 'assistant' || last.provider !== QWENWORK_PROVIDER || last.stopReason !== 'stop') return false;
  if (last.content.some((block) => block.type === 'toolCall')) return false;
  const text = last.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  return looksLikeAbandonedStep(text);
}

// Wire protocol shared by the adapter, the Hub and the plugin. A bump is breaking:
// mismatched peers are rejected with VERSION_MISMATCH and never fall back to older semantics.
export const PROTOCOL = 3;

// Capability flags advertise shipped features only; they never select a legacy code path.
export const CAPABILITIES = Object.freeze({
  agentApproval: true,
  commandReceipts: true,
  byteBudgetReads: true,
  chunkedImages: true,
  chunkedImages: true,
});

// A state file carries the marker of the protocol that wrote it. Any earlier marker is migrated by rewriting it
// (serverId, secret and trusts survive); a newer marker means a downgrade and must be refused. The Hub and the
// adapter both read this file, so the rule is defined once, here.
export const isKnownProtocol = marker => Number.isInteger(marker) && marker >= 1 && marker <= PROTOCOL;

export const VERSION_MISMATCH_HINT = '画布桥已升级为不兼容协议；请关闭其他会话中的旧版适配器与插件窗口，重新加载插件并重启服务。';

// @ts-check

/**
 * 校验通道适配器是否满足 ChannelAdapter 契约
 * @param {import('../types.mjs').ChannelAdapter} adapter
 * @returns {import('../types.mjs').ChannelAdapter}
 */
export function assertChannelAdapter(adapter) {
  if (!adapter || (adapter.name !== "feishu" && adapter.name !== "webchat")) {
    throw new Error(`Invalid channel adapter name: ${adapter?.name}`);
  }
  if (typeof adapter.start !== "function") {
    throw new Error(`Channel adapter "${adapter.name}" missing start()`);
  }
  if (typeof adapter.send !== "function") {
    throw new Error(`Channel adapter "${adapter.name}" missing send()`);
  }
  if (typeof adapter.stop !== "function") {
    throw new Error(`Channel adapter "${adapter.name}" missing stop()`);
  }
  return adapter;
}

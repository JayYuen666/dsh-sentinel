// lib/settings-names.ts —— 设置条目身份的两个常量；零导入，客户端可引而不拖入 schema 运行时。

/**
 * 设置命名空间 == 持有本 schema 的那个 profile 条目 id。
 * 宿主当前没有 `register`：它从条目导出的 `Config` 隐式注册，命名直接取 `entry.options.id`，
 * 写入侧也按同一个 `options.id === ns` 找回条目。卡片侧读/写用的是
 * `ctx.configForms.get(条目 id)`——所以这个常量必须与 cordis.patch.yml 里
 * `sentinel-settings` 那一行的 `id` 逐字相同，改一处就得改另一处。
 */
export const SETTINGS_NS = "sentinel-settings";

/**
 * 设置条目向运行条目暴露值的服务名（`ctx.provide` / `ctx.get` 的官方可选读法：
 * 未提供时 `ctx.get(name)` 返回 undefined 而不抛错——运行条目据此判定「设置接口不在」）。
 * 刻意不叫 sentinel：名字要说明它是**值取值接口**，不是闸门本身。
 */
export const SETTINGS_READER = "sentinelSettings";

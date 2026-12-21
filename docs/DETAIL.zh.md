# dsh-sentinel 详情

![哨兵的四段能力，以及每一段交给的官方基座](images/capability-map.zh.svg)

下面这些图就是细节。每张图随包发布、在本地渲染；保留的文字只有必须当文本复制的那部分。

## 设置分区

![按 order 33 到 37 排列的五个设置分区，另加一张只读详情卡](images/settings-pages.zh.svg)

## 守卫在哪里判

![从一次工具调用到一条裁决的四个步骤、权限矩阵与取证门](images/guard-flow.zh.svg)

## 一个没有门禁引擎的宿主，门禁补的是什么

![项目声明、九条语言族另加 Bazel 与 Makefile test 入口、每条检查的三种结果、同回合 steer 续跑与门禁常见的八处错误结论](images/gate-flow.zh.svg)

## 中断恢复在哪里停

![中断恢复的三张延迟表、请求重试的先后顺序与可选的宿主恢复服务](images/rescue-flow.zh.svg)

## 经验库里留着什么

![经验的生命周期、什么让规则移动以及库里存了什么](images/lessons-flow.zh.svg)

## 四十个设置键

![四十个设置键的默认值、归属段与是否部署值，以及每个键的作用](images/keys-flow.zh.svg)

## 数据命名空间

![十二个命名空间方法、拒绝码、装配时按段让出与隐私边界](images/namespace-flow.zh.svg)

`state` 与 `stats` 带 `results`：宿主通过 `tools/result` 交回的最终结果总数、成功数与失败数。`isError: true` 的结果计入失败；预执行阶段被拒绝的调用以错误结果交回，也计入失败。这组计数只保存在当前进程内，重载后从零开始；计数不区分失败来自哪一段或哪一来源。

## 与四个旧插件共存及退役

![装配时按段让出、恢复需重新装配、先装后卸的迁移顺序，以及四条 deprecate 命令](images/retire-flow.zh.svg)

问题与 PR：https://github.com/JayYuen666/dsh-sentinel/issues

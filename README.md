# dsh-go-cost-banner

手机端 dsh-Go 的「缓存未命中费用」提示卡：输入框上方一张两行卡片，按**你看到它的那一刻**的峰谷价算，按钮「新开会话 / 知道了」。

```
本会话上下文 ≈ 105k token · 刚刚还在用 · 若缓存失效约 0.11 元
新开约 <0.01 元 · 空闲价            [新开会话]
[知道了]
```

## 它怎么算

| 量 | 取法 |
| --- | --- |
| 上下文 token | 本会话最近一次 `assistant/message` 的 `input + cacheRead + cacheWrite + output`；刚打开会话时用 `session.snapshotEvents()` 回填 |
| 继续这个会话的代价 | `contextTokens × 未命中单价`（缓存失效的极端情况；命中价低两个数量级，所以卡片写「若缓存失效约」） |
| 新开会话的代价 | `(3072/3) × 未命中单价 + (3072/3) × 命中单价`（交接摘要的重放） |
| 峰或谷 | 北京时间周一至周五 9:00–12:00、14:00–18:00 为高峰；**周六日与法定节假日全天为谷**（调休上班的周末也按谷算） |

谷价（元 / 百万 token）与峰价（= 谷价 ×2）：

| 模型 | 命中 谷/峰 | 未命中 谷/峰 | 输出 谷/峰 |
| --- | --- | --- | --- |
| deepseek-flash | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| deepseek-v4-pro | 0.15 / 0.30 | 4.5 / 9 | 13.5 / 27 |

来源：<https://api-docs.deepseek.com/zh-cn/quick_start/pricing>（2026-11-26 核对）。价格、节假日与估算 token 数都写在 `lib/index.js` 顶部的 `PRICES` / `DEFAULT_HOLIDAYS` / `ESTIMATE_TOKENS`，改一处即可。

## 什么时候出现

- 上下文 ≥ 20k token 且（≥ 80k token，或距上次发言 ≥ 12 小时）：两档门槛与桌面插件 `dsh-cold-session-hint` 一致。
- 「知道了」按 `round(token / 20000)` 记一个档位，上下文涨一档才会再出现；「新开会话」直接执行 App 的 `/new`，不记忆档位。

## 装到手机

```bash
# 1. 传目录（手机连 USB 调试后）
hdc file send cost-banner-plugin /data/local/tmp/cost-banner-plugin -r
# 2. 在 App 里进终端（引擎宿主的终端），把目录放进插件目录并注册
cp -r /data/local/tmp/cost-banner-plugin /root/.dsh/dsh-go/plugins/
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/cost-banner-plugin
# 3. 重启 App 会话，输入框上方出现提示卡
```

「重置引擎」不会删 `plugins/` 下的目录，重装同一个插件是幂等的。

## 接缝（`composer.banner`）怎么用

清单声明（一插件一条）：

```json
"dshGo": {
  "v": 1,
  "contributes": { "composer.banner": [{ "id": "cost", "icon": "wallet" }] }
}
```

宿主半侧注册：

```js
ctx.inject(['dshGo'], (ctx) => {
  ctx.effect(() => ctx.dshGo.banner('cost', {
    data: (scope, emit) => { emit({ text: '…', note: '…', tone: 'warn', actions: [{ id: 'open', label: '新开会话' }, { id: 'dismiss', label: '知道了' }] }); return () => {} },
    actions: { open: () => [{ type: 'command', name: 'new' }] },
  }));
});
```

- 数据形状：`{ text(必填 ≤120), note?(≤90), icon?, tone?: good|warn|bad|info|muted, actions?: [{id,label(≤8)}] ≤2 }`，`null` = 收起。
- 改数据：`emit(next)`；按钮点按走 `POST /dsh-go/v1/invoke {surface:"composer.banner", id, action}`，返回 effects（这里是 App 的 `/new`）。
- 图标名只能取 `sdk/plugin-kit/schema/view.schema.json` 的 162 个枚举（`wallet`、`coin`、`chart`…；`sparkles` 不在内）。

## 自检

```bash
export PATH=$HOME/dsh-ohos-build/node24/bin:$PATH
cd ~/dsh-ohos-build/src/dsh-go
node sdk/plugin-kit/bin/check.mjs --load /path/to/cost-banner-plugin
# 期望：原生界面能显示（提示卡 1）/ 已加载宿主半侧：1 项可用 / 无未注册告警
```

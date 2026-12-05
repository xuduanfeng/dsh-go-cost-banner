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
| 上下文 token | 本会话最近一次 `assistant/message` 的 `input + cacheRead + cacheWrite + output`（含上一条回复的输出，因为下一条请求会把它再当输入读一遍；所以数字可能比 App 的上下文占用多最后一轮输出）；会话没打开/快照不完整时用 `sessionQuery.readSession()` 从磁盘回放整份日志；算完写进本地缓存，重启后第一屏直接出卡 |
| 继续这个会话的代价 | `contextTokens × 未命中单价`（缓存失效的极端情况；命中价低两个数量级，所以卡片写「若缓存失效约」） |
| 新开会话的代价 | `(3072/3) × 未命中单价 + (3072/3) × 命中单价`（交接摘要的重放） |
| 峰或谷 | 北京时间周一至周五 9:00–12:00、14:00–18:00 为高峰；**周六日与法定节假日全天为谷**（调休上班的周末也按谷算） |

谷价（元 / 百万 token）与峰价（= 谷价 ×2）：

| 模型 | 命中 谷/峰 | 未命中 谷/峰 | 输出 谷/峰 |
| --- | --- | --- | --- |
| deepseek-flash | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| deepseek-v4-pro | 0.15 / 0.30 | 4.5 / 9 | 13.5 / 27 |

来源：<https://api-docs.deepseek.com/zh-cn/quick_start/pricing>（2026-11-26 核对）。价格、节假日与估算 token 数都写在 `lib/index.js` 顶部的 `PRICES` / `DEFAULT_HOLIDAYS` / `ESTIMATE_TOKENS`，改一处即可。

## 本地缓存（0.1.8）

手机引擎不常驻活会话，大会话（实测 155k/160k token）回放要 45–100 秒。插件把算出的上下文长度原子写入
`/data/storage/el2/base/files/cost-banner-state.json`（`{v:1, sessions:{id:{context,model,lastAt,estimated}}}`）：
启动时同步读入，卡片直接出；新值覆盖旧值（compact 后上下文变小，不取 max）；文件损坏/读不到一律当空缓存，
自动回退到实时计算。排障日志在同目录 `cost-banner.log`（带 ISO 时间戳，数字不打码）。

**历史会话回填**：只算点开过的会话不够——用户还想知道从没打开过的历史长会话要花多少钱。插件在启动 3 秒后
用 `sessionQuery.listSessions()` 枚举整个会话库，对缓存里没有的逐个 `readSession()` 从磁盘回放，算完立即落盘。
store 里的条目就是进度，杀进程后下次启动接着算；一次只读一个、间隔 250 ms、单趟预算 300 秒 / 最多 200 个，
超出的留到下次。单次回放超时 200 秒；若回填超时，该会话只冷却 10 分钟（避免同一份大会话并发回放），
冷却到期后交互侧会自动补读一次。导入类会话没有 usage，按文本长度估算并标「估算」。

回填遇到「读完整份日志也没有可用 usage」的小会话（估算 < 1000 token）会落一个 `empty` 终态，下次启动直接跳过，不再每次重读；这些会话之后长出 usage 时，本进程内的 live 事件会覆盖终态；插件未运行期间长大的会话，打开时若快照有更新的 usage 也会触发重读。

已知限制：store 里 ≥20k 的精确值不会在首屏重新核对（每进程只核对 <20k 的条目）；若会话在插件未运行时长大，首屏可能按旧值显示，下一条 usage 事件会自动纠正。

三种标记文案：快照里的值还没和完整日志核对时标「（快照值）」；读盘超时或重试耗尽后改说「快照值可能少报，完整日志未读到」；usage 事件里没有 `model` 时按 flash 价计，并在 note 标「未记录模型，按 flash 价」。
活会话快照可能只含开头一段，这种近似值只用于当前内存、不落盘（否则回填会跳过它、把近似值锁死）；
近似值即使已 ≥ 20k（能出卡）也会补一次 `readSession` 升级成精确值，避免少报费用。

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

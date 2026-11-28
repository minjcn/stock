# 公众号「猎龙阳神」每日 21:00 摘要

每天 21:00（Asia/Shanghai）抓取公众号「猎龙阳神」当天发布的文章，生成要点摘要，推送到飞书群。
21:15、21:35 各补跑一次，应付搜狗/微信风控的临时拦截（同一份日报当天只发一次）。

## 链路

```
launchd 21:00 / 21:15 / 21:35
  └─ run.sh → digest.mjs
       1. 本机 Chrome 无头渲染搜狗微信垂搜
          https://www.sogou.com/iweixin?tab=weixin_vertical&query=猎龙阳神
          → 取「来源 = 猎龙阳神」的候选文章（带搜狗签名直链）
       2. 渲染签名直链，抽取 #activity-name / #publish_time / #js_content
          （微信对无头访问有抽样「环境异常」校验，失败会换新进程重试）
       3. `dsh headless`（本机 DeepSeek 账号，无需额外 API Key）生成
          主旨 / 要点 / 观点 三段式摘要
       4. lark-cli（bot 身份）把 markdown 日报发到飞书群
       5. 记录已总结文章与当日发信状态，避免重复推送
```

## 文件

| 文件 | 作用 |
| --- | --- |
| `digest.mjs` | 主流程：抓取 → 过滤去重 → 总结 → 发送 |
| `lib/chrome.mjs` | 用本机 Chrome `--headless --dump-dom` 拿渲染后 HTML（零依赖） |
| `lib/sogou.mjs` | 搜狗微信垂搜解析 + 文章正文/元信息抽取 |
| `lib/summarize.mjs` | 调用 `dsh headless` 做摘要 |
| `lib/feishu.mjs` | 调用 `lark-cli` 发 markdown 消息 |
| `config.json` | 账号名、chat_id、时间窗、篇数上限 |
| `run.sh` | launchd 入口，固定 PATH 与日志路径 |
| `install.sh` | 部署到固定目录并注册 launchd 任务 |
| `launchd/com.dsh.wechat-digest.plist` | 21:00 / 21:15 / 21:35 三次触发 |

运行时零依赖：Node ≥ 22 自带 `fetch`，其余只用系统 Chrome 与 `dsh` / `lark-cli`。

## 安装

```sh
cd wechat-digest
./install.sh          # 复制到 ~/.dsh/state/wechat-digest/app 并注册 launchd
```

脚本会：rsync 到固定目录 → 生成 `~/Library/LaunchAgents/com.dsh.wechat-digest.plist`
→ `launchctl bootstrap` → 打印任务状态。

## 运行与排查

```sh
node digest.mjs --dry-run --verbose   # 只抓取+总结，不发送，打印到 stdout
node digest.mjs                       # 真发一次
node digest.mjs --force               # 忽略去重记录重跑
launchctl kickstart -k "gui/$(id -u)/com.dsh.wechat-digest"   # 立刻触发一次定时任务

tail -f ~/.dsh/state/wechat-digest/logs/$(date +%F).log
tail -f ~/.dsh/state/wechat-digest/logs/launchd.out.log
```

状态文件 `~/.dsh/state/wechat-digest/state.json`：

- `seen`：已总结文章（key = 发布时间|标题）
- `digestDates`：已发过正式日报的日期
- `lastQuietDate`：已发过「无更新」提示的日期
- `lastRun`：最近一次运行时间

## 配置项（`config.json`）

| 字段 | 说明 |
| --- | --- |
| `accountName` | 公众号名称，同时用于过滤搜索结果来源 |
| `chatId` | 飞书群 chat_id |
| `lookbackHours` | 只处理该时间窗内发布的文章（默认 48 小时，容忍索引延迟与漏跑一天） |
| `maxArticles` | 单次最多总结篇数 |
| `sendWhenQuiet` | 当天没有新文章时是否也发一条「无更新」 |
| `summaryMaxChars` | 单篇摘要字数上限 |

环境变量：`WX_DIGEST_STATE`（状态目录）、`WX_DIGEST_LOOKBACK_HOURS`（覆盖时间窗）、`CHROME_PATH`、`DSH_BIN`、`LARK_CLI`。

## 已知限制

1. **来源是搜狗微信索引**：新文章入库有几分钟到几小时的延迟；21:00 没收录的，21:15 / 21:35 补跑或次日 48 小时窗口内会补上。
2. **微信对无头访问抽样校验**：命中「环境异常」页时当次读不到全文，脚本会换新 Chrome 进程重试 4 次、必要时整轮再来一遍；仍失败则当天只发一条说明，不会静默漏掉。
3. **搜狗偶发登录墙/验证码**：连续大量请求会触发；本任务每天只请求一两次，正常情况下不会命中。
4. **依赖本机开机**：launchd 在用户登录会话里触发；21:00 机器睡眠时，唤醒后会补跑。

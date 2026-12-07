# 本地搜索卸载

把联网搜索和本地文件搜索交给本机跑的小千问模型，**工具调用立即返回**，主智能体可以继续做别的工作，之后再来取结果。

## 为什么这样分工

检索留在 harness 里做，本地模型只负责「把检索到的东西整理成答案」：

- 联网走 DSH 自己的 `ctx.web` 服务，省得插件再实现一遍搜索provider；
- 本地是受限的目录遍历（跳过 `node_modules`/`.git`，只读文本文件，有文件数和字节上限）；
- 本地模型拿到的是一段已经编号好的资料，只做归纳和引用。

这样分工是因为 4B 模型整理资料很在行，自己驱动工具循环却容易跑偏。它在这个插件里**没有**任何工具，只有一个提示词。

## 四个工具

| 工具 | 作用 |
|---|---|
| `search_offload` | 开始一个后台搜索，立刻返回任务 id；`scope` 可选 `web` / `local` / `image` / `both` |
| `search_offload_result` | 取结果，`waitMs` 可以让它等一会儿 |
| `search_offload_index_images` | 把某个目录下的图片 OCR 成可检索索引（后台跑） |
| `search_offload_list` | 看最近的任务队列 |

典型用法：先 `search_offload`，接着做别的事，过几轮再 `search_offload_result`。

开启 `autoPoll` 后不必自己记着去取：任务一完成就会出现在系统提示里（「后台搜索有结果还没取」），
取走结果后这条提示自动消失。关掉它则完全依赖主动查询。

## 图片 OCR 索引

`scope: "image"` 搜的不是图片本身，而是**索引里的图片文字**。

先用 `search_offload_index_images` 建索引：遍历目录里的 png/jpg/webp/bmp/gif，逐张发给视觉模型
抽文字，结果落到 JSON（默认 `~/.dsh/search-offload/image-index.json`）。之后再搜就是纯文本匹配，
不碰模型、毫秒级返回。

- 只处理**新增或修改过**的图片；`force: true` 强制重做
- 每张约 3–5 秒，所以索引任务也在后台跑，`search_offload_list` 能看到进度（如 `37/200`）
- 需要视觉端点：端点配置里 `vision: true` 的才允许建索引，文本模型会直接报错
- 索引建好之后，用哪个模型来搜都行——只有 OCR 那一步需要视觉

## 配置

补丁里的 `config`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `endpoints` | 两个本地端点 | 每个含 `id`、`label`、`baseURL`、`model`；工具参数 `model` 按 id 选，不填用第一个 |
| `maxResults` | 8 | 联网来源上限 |
| `maxMatches` | 12 | 本地命中行上限 |
| `maxFiles` | 2000 | 本地最多扫描文件数 |
| `maxTokens` | 700 | 摘要输出上限 |
| `timeoutMs` | 120000 | 单次任务总超时 |
| `autoPoll` | true | 完成后把任务写进系统提示主动提醒；取走结果后提示自动消失 |
| `imageIndexPath` | `~/.dsh/search-offload/image-index.json` | 索引落盘位置 |
| `imageMaxFiles` | 5000 | 一次索引最多遍历的图片数 |
| `imageMaxBytes` | 8 MB | 超过这个大小的图片跳过（base64 后请求体太大） |
| `ocrLimit` | 200 | 每次索引任务最多 OCR 的张数，超出的留到下次 |
| `ocrTimeoutMs` | 60000 | 单张 OCR 超时 |

端点配置里多一个 `vision` 字段：`true` 表示该端点能读图、可以承担 OCR；`false` 的端点建索引时会被拒绝。

## 限制

- 任务只存在内存里，DSH 重启就没了；一个任务最多保留 30 条。
- 本地搜索是纯文本匹配（全部关键词都要出现），不做语义检索，也不读 PDF/Office 文档。
- 联网那半依赖 profile 里已挂载的 web 搜索服务；没挂载时该半会明确报错。
- 本地模型必须真的在跑，地址不通会返回 HTTP 错误而不是静默降级。
- 摘要质量受模型能力限制，适合「找事实、给结论、标来源」，不适合需要严谨论证的长篇分析。
- OCR 只抽**文字**：没有文字的图片（纯风景、人像）索引里是空条目，搜不到；小字号、手写体识别率会明显下降。
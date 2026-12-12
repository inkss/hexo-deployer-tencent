# hexo-deployer-tencent

一个 Hexo 部署插件：将本地静态目录增量上传到腾讯云 COS，并按配置刷新 CDN 或 EdgeOne 缓存。适用于 Hexo 6 及以上版本。

## 核心功能

- **增量上传**：递归扫描 `upload_dir`，流式计算本地文件 MD5；与 COS 上文件的 MD5 元数据或 ETag 比对，仅上传变更文件。
- **冗余清理**：可选删除 COS 中本地已不存在的对象；默认关闭。
- **缓存刷新**：按 `cdn_domains` 为每个域名生成刷新 URL，支持 CDN 与 EdgeOne 两种模式。
- **刷新过滤**：按域名配置 `ignore_paths` 和 `ignore_extensions`，只过滤刷新范围，不影响文件上传与删除。
- **首页路径转换**：开启 `refresh_index_page` 后，将 `*/index.html` 映射为目录路径；根目录 `index.html` 映射为 `/`。
- **错误可见**：配置错误与部署失败均会输出到控制台并向 Hexo 抛出错误，便于 CI 感知失败。

## 工作流程

```text
hexo deploy
  └─ tencent-cos deployer
     ├─ validateConfig       校验并归一化配置
     ├─ initClients          初始化 COS / CDN / EdgeOne 客户端
     └─ main
        ├─ getFiles                  递归扫描本地文件（忽略符号链接）
        ├─ calculateMD5              流式计算本地 MD5
        ├─ headObject + getRemoteMd5 读取远端 MD5/ETag 并比对
        ├─ uploadFile                上传变更文件（重试 + MD5 元数据）
        ├─ listCosFiles              分页列出远程对象（仅清理时）
        ├─ deleteCosFiles            分批删除远程冗余对象（仅清理时）
        ├─ buildPurgeUrls            构造刷新 URL（过滤 + 编码 + 首页转换）
        └─ purgeCdnCache / purgeEdgeOneCache
```

## 安装与运行

在 Hexo 项目根目录执行：

```bash
npm install hexo-deployer-tencent
hexo generate && hexo deploy
```

插件注册的部署器名称为 `tencent-cos`，需与 `_config.yml` 中的 `deploy.type` 保持一致。

## 配置

### 最小配置

```yaml
deploy:
  type: tencent-cos
  secret_id: AKIDxxxxxxxx
  secret_key: xxxxxxxx
  bucket: my-site-1250000000
  region: ap-guangzhou
  upload_dir: public
```

最小配置只上传变更文件，不删除远程文件，也不刷新缓存。

### 完整配置

```yaml
deploy:
  type: tencent-cos
  secret_id: AKIDxxxxxxxx
  secret_key: xxxxxxxx
  bucket: my-site-1250000000
  region: ap-guangzhou
  upload_dir: public

  cache_type: cdn           # cdn（默认）或 edgeone
  cdn_domains:
    - domain: https://static.example.com
      ignore_extensions: ['.html']
    - domain: https://example.com
      ignore_paths: ['/js', '/css', '/img']

  remove_remote_files: true # 默认 false
  refresh_index_page: true  # 默认 false
  concurrency: 10           # 默认 10，范围 1~50
  enable_log: false         # 默认 false
```

EdgeOne 模式只需将 `cache_type` 改为 `edgeone`：

```yaml
deploy:
  type: tencent-cos
  secret_id: AKIDxxxxxxxx
  secret_key: xxxxxxxx
  bucket: my-site-1250000000
  region: ap-guangzhou
  upload_dir: public
  cache_type: edgeone
  cdn_domains:
    - domain: https://example.com
```

### 顶层配置项

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `type` | String | 是 | - | 固定为 `tencent-cos` |
| `secret_id` | String | 是 | - | 腾讯云 SecretId |
| `secret_key` | String | 是 | - | 腾讯云 SecretKey |
| `bucket` | String | 是 | - | COS 存储桶名称，如 `my-site-1250000000` |
| `region` | String | 是 | - | COS 区域，如 `ap-guangzhou` |
| `upload_dir` | String | 是 | - | 相对于 Hexo 根目录的上传目录，通常为 `public` |
| `cache_type` | String | 否 | `cdn` | 缓存类型：`cdn` 或 `edgeone` |
| `cdn_domains` | Array | 否 | `[]` | 刷新域名列表；为空时不刷新缓存 |
| `remove_remote_files` | Boolean | 否 | `false` | 是否删除 COS 中本地已不存在的文件 |
| `refresh_index_page` | Boolean | 否 | `false` | 是否将 `*/index.html` 刷新为目录路径 |
| `concurrency` | Number | 否 | `10` | 上传并发数；小于 1 按 1 处理，大于 50 按 50 处理 |
| `enable_log` | Boolean | 否 | `false` | 是否打印过程日志；错误日志始终输出 |

必填项必须是非空字符串，且不能保留 `your_<参数名>` 占位值。非数字 `concurrency`、非数组 `cdn_domains`、非法 `cache_type` 都会导致配置校验失败。

### `cdn_domains` 子项

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `domain` | String | 是 | `http://` 或 `https://` 开头的域名；可带端口和末尾 `/`，不支持路径、查询串、片段或用户名密码 |
| `ignore_paths` | Array | 否 | 刷新时忽略的相对路径，元素为非空字符串；首尾 `/` 会被去除 |
| `ignore_extensions` | Array | 否 | 刷新时忽略的扩展名，元素必须以 `.` 开头，比较时忽略大小写 |

`ignore_paths` 按路径前缀匹配：`/js` 规范化为 `js`，会匹配 `js/app.js`，但不会匹配 `json/app.js`。`ignore_paths` 与 `ignore_extensions` 只影响缓存刷新，不影响上传和删除。

## 行为说明

### 文件同步

- 本地路径转换为 COS Key 时使用 `/` 作为分隔符；越界路径和符号链接会被跳过。
- 每个文件通过 `headObject` 读取远端 MD5：优先使用本插件上传时写入的 `x-cos-meta-md5`，否则回退到简单上传对象的 `ETag`。MD5 一致则跳过上传，404 视为新文件。
- 上传时写入 `x-cos-meta-md5` 元数据，供后续部署比对。
- 开启 `remove_remote_files` 时，先分页列出远程对象（忽略以 `/` 结尾的目录占位对象），再删除本地不存在的 Key，每批最多 1000 个。
- 若开启清理但 `upload_dir` 中没有任何文件，部署会中止，避免误删整个站点。

### 缓存刷新

- 只有存在变更文件且 `cdn_domains` 非空时才会刷新；过滤后无 URL 时不会发起请求。
- URL 构造时会对文件名逐段编码，`#`、`?`、`%` 等字符不会被误解析。
- `refresh_index_page: true` 时：`about/index.html` 刷新为 `https://example.com/about/`，根目录 `index.html` 刷新为 `https://example.com/`；为 `false` 时保持原路径。
- `cdn` 模式调用腾讯云 CDN 的 `PurgeUrlsCache`，每批最多 1000 个 URL。
- `edgeone` 模式会分页获取全部站点，按 hostname 匹配 `ZoneId`，读取刷新配额后创建任务：
  - URL 数不超过当日剩余配额：按 URL 刷新，方法为 `delete`。
  - URL 数超过剩余配额：回退为按 Hostname 刷新，方法为 `invalidate`。
  - 任一站点或任务失败会聚合错误并抛出，不会静默成功。

### 重试、并发与日志

- 上传、删除、刷新等云 API 调用使用相同重试策略：最多 3 次重试（共 4 次尝试），间隔 1s、2s、4s。
- 带明确 4xx 状态码的错误会立即失败；`408`、`429` 和 `5xx` 才会重试。
- `concurrency` 限制文件级并发数，默认 10，取值范围 1~50。
- `enable_log: true` 时会输出上传、删除、刷新过程日志；错误日志不受该开关影响。

## 开发与测试

安装依赖并运行单元测试：

```bash
npm install
npm test
```

仓库提供一个本地联调脚本：

```bash
cp .env.example .env
# 编辑 .env，填入真实 SECRET_ID / SECRET_KEY / BUCKET / REGION / DOMAIN_1 / DOMAIN_2
npm run debug
```

`npm run debug` 会直接操作 `.env` 中指定的真实 COS 存储桶与域名，并清空、重建项目内的 `public/` 样例目录，同时开启 `remove_remote_files`。请仅在测试桶上使用。`.env` 已被 Git 忽略，调试脚本和 `.env.example` 不随 npm 包发布。

## 目录结构

```text
.
├── index.js                   # Hexo 插件入口，注册 tencent-cos 部署器
├── lib/
│   ├── deployer.js            # 配置校验、文件同步、缓存刷新等核心逻辑
│   └── debug_deployer.js      # 本地联调脚本（仓库内使用）
├── test/
│   └── deployer.test.js       # node:test 单元测试
├── public/                    # 联调用的静态样例目录
├── .env.example               # 联调环境变量模板
├── package.json
└── readme.md
```

npm 包仅包含 `index.js`、`lib/deployer.js`、`package.json`、`readme.md` 与 `LICENSE`。

## 许可证

MIT License
